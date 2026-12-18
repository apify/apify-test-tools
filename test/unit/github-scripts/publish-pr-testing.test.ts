import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type * as PublishPrTesting from '../../../workflow-scripts-src/publish-pr-testing.js';

const BUNDLE = new URL('../../../.github/scripts/publish-pr-testing.mjs', import.meta.url).href;

const {
    createOperations,
    formatCommitMessage,
    formatRunTrailer,
    isLockHeld,
    LOCK_STEP_NAME,
    parseRunTrailer,
    publishWithLock,
}: typeof PublishPrTesting = await import(BUNDLE);

type Job = PublishPrTesting.Job;
type PublishOperations = PublishPrTesting.PublishOperations;

const OWN_RUN = { runId: '200', attempt: '1' };
const OTHER_RUN = { runId: '100', attempt: '2' };

const jobWithLockStep = (jobStatus: string, stepStatus: string): Job => ({
    status: jobStatus,
    steps: [
        { name: 'Set up job', status: 'completed' },
        { name: LOCK_STEP_NAME, status: stepStatus },
        { name: 'Test', status: 'queued' },
    ],
});

describe('run trailer', () => {
    it('reads back the run attempt formatCommitMessage writes', () => {
        const message = formatCommitMessage({
            repository: 'org/repo',
            prNumber: '12',
            headSha: 'abcdef1234567890',
            run: OTHER_RUN,
        });
        expect(message).toContain('apify-test-tools/pr-testing: org/repo#12 @ abcdef1');
        expect(message).toContain('PR-Head: abcdef1234567890');
        expect(parseRunTrailer(message)).toStrictEqual(OTHER_RUN);
    });

    it('finds nothing in a commit this script did not make', () => {
        expect(parseRunTrailer('chore: init\n\nRun: tests')).toBeUndefined();
    });

    it('formats the trailer as run id and attempt', () => {
        expect(formatRunTrailer(OTHER_RUN)).toBe('Run: 100/2');
    });
});

describe('isLockHeld', () => {
    it('is held while the lock step has not finished', () => {
        expect(isLockHeld([jobWithLockStep('in_progress', 'queued')])).toBe(true);
        expect(isLockHeld([jobWithLockStep('in_progress', 'in_progress')])).toBe(true);
    });

    it('is free once the lock step finished, while the tests still run', () => {
        expect(isLockHeld([jobWithLockStep('in_progress', 'completed'), { status: 'in_progress' }])).toBe(false);
    });

    it('is free once the job holding it ended, e.g. failed or cancelled before the step', () => {
        expect(isLockHeld([jobWithLockStep('completed', 'queued')])).toBe(false);
    });

    it('is held while the holding job has not started yet and the run still has unfinished jobs', () => {
        expect(isLockHeld([{ status: 'completed', steps: [] }, { status: 'queued' }])).toBe(true);
    });

    it('is free once the build job finished its lock step, while the test job is still queued', () => {
        const buildJob = (status: string, stepStatus: string): Job => ({
            status,
            steps: [
                { name: 'Set up job', status: 'completed' },
                { name: LOCK_STEP_NAME, status: stepStatus },
                {
                    name: 'Pass the builds to platformTest',
                    status: stepStatus === 'completed' ? 'completed' : 'queued',
                },
            ],
        });
        // platformTest waits for platformBuild, so it has no steps yet; unitTest runs alongside
        const testJob: Job = { status: 'queued' };
        const unitTest: Job = { status: 'in_progress', steps: [{ name: 'Lint', status: 'in_progress' }] };
        expect(isLockHeld([buildJob('in_progress', 'in_progress'), testJob, unitTest])).toBe(true);
        expect(isLockHeld([buildJob('in_progress', 'completed'), testJob, unitTest])).toBe(false);
        expect(isLockHeld([buildJob('completed', 'completed'), testJob, unitTest])).toBe(false);
    });

    it('is free when every job of the run finished without the lock step', () => {
        expect(isLockHeld([{ status: 'completed', steps: [{ name: 'Lint', status: 'completed' }] }])).toBe(false);
    });
});

describe('publishWithLock', () => {
    // Fake operations: a tip with a message, and the jobs the holder reports on each call
    const makeOps = ({
        tipMessage,
        jobsSequence = [],
        pushResults = ['pushed'],
    }: {
        tipMessage?: string;
        jobsSequence?: (Job[] | undefined)[];
        pushResults?: ('pushed' | 'tip-moved')[];
    }) => {
        let clock = 0;
        const ops = {
            fetchTip: vi.fn(async () => (tipMessage === undefined ? undefined : 'tip-sha')),
            readMessage: vi.fn(async () => tipMessage ?? ''),
            listJobs: vi.fn(async () => jobsSequence.shift()),
            createCommit: vi.fn(async () => 'new-sha'),
            push: vi.fn(async () => pushResults.shift() ?? 'pushed'),
            sleep: vi.fn(async (ms: number) => {
                clock += ms;
            }),
            now: () => clock,
            log: vi.fn(),
        } satisfies PublishOperations;
        return ops;
    };
    const publish = async (ops: PublishOperations, timeoutMs = 60_000) =>
        publishWithLock({
            ops,
            ownRun: OWN_RUN,
            message: 'message',
            runUrl: ({ runId }) => `https://example.com/runs/${runId}`,
            pollIntervalMs: 10_000,
            timeoutMs,
        });
    const heldBy = `chore\n\n${formatRunTrailer(OTHER_RUN)}`;

    it('creates the branch when it does not exist yet', async () => {
        const ops = makeOps({});
        await expect(publish(ops)).resolves.toBe('new-sha');
        expect(ops.createCommit).toHaveBeenCalledWith(undefined, 'message');
        expect(ops.push).toHaveBeenCalledWith('new-sha', undefined);
        expect(ops.sleep).not.toHaveBeenCalled();
    });

    it('takes a tip this script did not make as free', async () => {
        const ops = makeOps({ tipMessage: 'chore: init' });
        await publish(ops);
        expect(ops.listJobs).not.toHaveBeenCalled();
        expect(ops.push).toHaveBeenCalledWith('new-sha', 'tip-sha');
    });

    it('waits while another run holds the lock, then pushes on top of its commit', async () => {
        const ops = makeOps({
            tipMessage: heldBy,
            jobsSequence: [
                [jobWithLockStep('in_progress', 'in_progress')],
                [jobWithLockStep('in_progress', 'completed')],
            ],
        });
        await publish(ops);
        expect(ops.listJobs).toHaveBeenCalledWith(OTHER_RUN);
        expect(ops.sleep).toHaveBeenCalledTimes(1);
        expect(ops.log).toHaveBeenCalledWith(
            'Waiting for apify-test-tools/pr-testing, held by https://example.com/runs/100',
        );
        expect(ops.createCommit).toHaveBeenCalledWith('tip-sha', 'message');
    });

    it("polls only the holder's jobs while it waits, and says so once a minute", async () => {
        const held = () => [jobWithLockStep('in_progress', 'in_progress')];
        const ops = makeOps({
            tipMessage: heldBy,
            // 150 polls 1 s apart, then free
            jobsSequence: [...Array.from({ length: 150 }, held), [jobWithLockStep('in_progress', 'completed')]],
        });
        await publishWithLock({
            ops,
            ownRun: OWN_RUN,
            message: 'message',
            runUrl: ({ runId }) => `https://example.com/runs/${runId}`,
            pollIntervalMs: 1000,
            timeoutMs: 60 * 60_000,
        });
        expect(ops.listJobs).toHaveBeenCalledTimes(151);
        expect(ops.fetchTip).toHaveBeenCalledTimes(1);
        // At 0 s, 60 s and 120 s
        expect(ops.log).toHaveBeenCalledTimes(4);
        expect(ops.log).toHaveBeenLastCalledWith('Pushed new-sha to apify-test-tools/pr-testing');
        expect(ops.push).toHaveBeenCalledWith('new-sha', 'tip-sha');
    });

    it("takes the lock when the holder's run no longer exists", async () => {
        const ops = makeOps({ tipMessage: heldBy, jobsSequence: [undefined] });
        await publish(ops);
        expect(ops.sleep).not.toHaveBeenCalled();
    });

    it('does not wait for its own earlier push, e.g. after the step was retried', async () => {
        const ops = makeOps({ tipMessage: `chore\n\n${formatRunTrailer(OWN_RUN)}` });
        await publish(ops);
        expect(ops.listJobs).not.toHaveBeenCalled();
    });

    it('checks again when another run pushed first', async () => {
        const ops = makeOps({ tipMessage: 'chore: init', pushResults: ['tip-moved', 'pushed'] });
        await publish(ops);
        expect(ops.fetchTip).toHaveBeenCalledTimes(2);
        expect(ops.push).toHaveBeenCalledTimes(2);
    });

    it('gives up after the timeout, naming the holder', async () => {
        const held = () => [jobWithLockStep('in_progress', 'in_progress')];
        const ops = makeOps({ tipMessage: heldBy, jobsSequence: Array.from({ length: 10 }, held) });
        await expect(publish(ops, 30_000)).rejects.toThrow('still held by https://example.com/runs/100');
        expect(ops.push).not.toHaveBeenCalled();
    });
});

describe('createOperations listJobs', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('asks again with the ETag, and reuses the last answer on 304 Not Modified', async () => {
        const jobs: Job[] = [jobWithLockStep('in_progress', 'in_progress')];
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                new Response(JSON.stringify({ jobs, total_count: 1 }), { status: 200, headers: { ETag: 'W/"abc"' } }),
            )
            .mockResolvedValueOnce(new Response(null, { status: 304 }));
        vi.stubGlobal('fetch', fetchMock);
        const ops = createOperations({ apiUrl: 'https://api.example.com', repository: 'org/repo', token: 'token' });

        await expect(ops.listJobs(OTHER_RUN)).resolves.toStrictEqual(jobs);
        await expect(ops.listJobs(OTHER_RUN)).resolves.toStrictEqual(jobs);

        const [firstUrl, firstInit] = fetchMock.mock.calls[0] as [string, RequestInit];
        const [secondUrl, secondInit] = fetchMock.mock.calls[1] as [string, RequestInit];
        expect(firstUrl).toBe(
            'https://api.example.com/repos/org/repo/actions/runs/100/attempts/2/jobs?per_page=100&page=1',
        );
        expect(secondUrl).toBe(firstUrl);
        expect(firstInit.headers).not.toHaveProperty('If-None-Match');
        expect(secondInit.headers).toHaveProperty('If-None-Match', 'W/"abc"');
    });
});

describe('createOperations on a real repository', () => {
    const originalCwd = process.cwd();
    let root: string;
    let remoteDir: string;
    let workDir: string;
    const gitIn = (cwd: string, ...args: string[]) =>
        execFileSync('git', args, {
            cwd,
            encoding: 'utf8',
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: 'Test',
                GIT_AUTHOR_EMAIL: 'test@example.com',
                GIT_COMMITTER_NAME: 'Test',
                GIT_COMMITTER_EMAIL: 'test@example.com',
            },
        }).trim();
    const git = (...args: string[]) => gitIn(workDir, ...args);

    beforeAll(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'apify-publish-pr-testing-'));
        remoteDir = path.join(root, 'remote.git');
        workDir = path.join(root, 'work');
        gitIn(root, 'init', '-q', '--bare', remoteDir);
        gitIn(root, 'init', '-q', '-b', 'main', workDir);
        fs.mkdirSync(path.join(workDir, '.github/workflows'), { recursive: true });
        fs.mkdirSync(path.join(workDir, 'src'));
        fs.writeFileSync(path.join(workDir, '.github/workflows/ci.yaml'), 'on: push\n');
        fs.writeFileSync(path.join(workDir, 'src/main.ts'), 'export {};\n');
        git('add', '.');
        git('commit', '-q', '-m', 'init');
        git('remote', 'add', 'origin', remoteDir);
        git('push', '-q', 'origin', 'main');
        process.chdir(workDir);
    });

    afterAll(() => {
        process.chdir(originalCwd);
        fs.rmSync(root, { recursive: true, force: true });
    });

    it('publishes the code without .github, and refuses to overwrite a tip that moved', async () => {
        const ops = createOperations({});
        await expect(ops.fetchTip()).resolves.toBeUndefined();

        const first = await ops.createCommit(
            undefined,
            formatCommitMessage({
                repository: 'org/repo',
                prNumber: '1',
                headSha: git('rev-parse', 'HEAD'),
                run: OWN_RUN,
            }),
        );
        await expect(ops.push(first, undefined)).resolves.toBe('pushed');
        await expect(ops.fetchTip()).resolves.toBe(first);
        expect(git('rev-parse', 'refs/remotes/origin/apify-test-tools/pr-testing')).toBe(first);
        expect(git('ls-tree', '--name-only', first)).toBe('src');
        expect(parseRunTrailer(await ops.readMessage(first))).toStrictEqual(OWN_RUN);

        const second = await ops.createCommit(first, 'second');
        expect(git('rev-parse', `${second}^`)).toBe(first);
        // Pushing as if the branch were still missing must not overwrite the first push
        await expect(ops.push(second, undefined)).resolves.toBe('tip-moved');
        await expect(ops.push(second, 'f'.repeat(40))).resolves.toBe('tip-moved');
        await expect(ops.fetchTip()).resolves.toBe(first);
        await expect(ops.push(second, first)).resolves.toBe('pushed');
        expect(gitIn(remoteDir, 'rev-parse', 'refs/heads/apify-test-tools/pr-testing')).toBe(second);
    });
});
