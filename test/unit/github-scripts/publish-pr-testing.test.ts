import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as PublishPrTesting from '../../../workflow-scripts-src/publish-pr-testing.js';

const BUNDLE = new URL('../../../.github/scripts/publish-pr-testing.mjs', import.meta.url).href;

const { createOperations, formatCommitMessage, publish }: typeof PublishPrTesting = await import(BUNDLE);

type PublishOperations = PublishPrTesting.PublishOperations;

const OWN_RUN = { runId: '200', attempt: '1' };

describe('formatCommitMessage', () => {
    it('names the PR, its head and the run that pushed it', () => {
        const message = formatCommitMessage({
            repository: 'org/repo',
            prNumber: '12',
            headSha: 'abcdef1234567890',
            run: { runId: '100', attempt: '2' },
        });
        expect(message).toBe(
            'apify-test-tools/pr-testing: org/repo#12 @ abcdef1\n\nPR-Head: abcdef1234567890\nRun: 100/2\n',
        );
    });
});

describe('publish', () => {
    const makeOps = ({ tip, pushResult = 'pushed' }: { tip?: string; pushResult?: 'pushed' | 'tip-moved' }) =>
        ({
            fetchTip: vi.fn(async () => tip),
            createCommit: vi.fn(async () => 'new-sha'),
            push: vi.fn(async () => pushResult),
            log: vi.fn(),
        }) satisfies PublishOperations;

    it('creates the branch when it does not exist yet', async () => {
        const ops = makeOps({});
        await expect(publish({ ops, message: 'message' })).resolves.toBe('new-sha');
        expect(ops.createCommit).toHaveBeenCalledWith(undefined, 'message');
        expect(ops.push).toHaveBeenCalledWith('new-sha', undefined);
    });

    it('publishes on top of the tip, whoever made it', async () => {
        const ops = makeOps({ tip: 'tip-sha' });
        await publish({ ops, message: 'message' });
        expect(ops.createCommit).toHaveBeenCalledWith('tip-sha', 'message');
        expect(ops.push).toHaveBeenCalledWith('new-sha', 'tip-sha');
    });

    it('fails, rather than retrying, when the tip moved: only the queued job should move it', async () => {
        const ops = makeOps({ tip: 'tip-sha', pushResult: 'tip-moved' });
        await expect(publish({ ops, message: 'message' })).rejects.toThrow(
            'apify-test-tools/pr-testing moved while this run was publishing to it',
        );
        expect(ops.push).toHaveBeenCalledTimes(1);
    });
});

describe('createOperations on a real repository', () => {
    const originalCwd = process.cwd();
    let root: string;
    let remoteDir: string;
    let workDir: string;
    const gitIn = (cwd: string, args: string[], input?: string) =>
        execFileSync('git', args, {
            cwd,
            encoding: 'utf8',
            input,
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: 'Test',
                GIT_AUTHOR_EMAIL: 'test@example.com',
                GIT_COMMITTER_NAME: 'Test',
                GIT_COMMITTER_EMAIL: 'test@example.com',
            },
        }).trim();
    const git = (...args: string[]) => gitIn(workDir, args);
    const remoteGit = (...args: string[]) => gitIn(remoteDir, args);
    const tryRemoteGit = (...args: string[]) => {
        try {
            return remoteGit(...args);
        } catch {
            return undefined;
        }
    };

    type Request = { method: string; endpoint: string; body: Record<string, unknown> };
    let requests: Request[];
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

    /** GitHub's Git database API, as far as publishing uses it, writing to the bare remote. */
    const fakeGitHub = async (url: string, init: RequestInit) => {
        const endpoint = url.replace('https://api.example.com/repos/org/repo/git/', '');
        const body = JSON.parse(init.body as string) as Record<string, unknown>;
        requests.push({ method: init.method!, endpoint, body });
        if (init.method === 'POST' && endpoint === 'trees') {
            const entries = body.tree as { mode: string; type: string; sha: string; path: string }[];
            const input = entries.map((e) => `${e.mode} ${e.type} ${e.sha}\t${e.path}\n`).join('');
            return json(201, { sha: gitIn(remoteDir, ['mktree'], input) });
        }
        if (init.method === 'POST' && endpoint === 'commits') {
            const parents = (body.parents as string[]).flatMap((parent) => ['-p', parent]);
            return json(201, {
                sha: remoteGit('commit-tree', body.tree as string, ...parents, '-m', body.message as string),
            });
        }
        if (init.method === 'POST' && endpoint === 'refs') {
            if (tryRemoteGit('rev-parse', '--verify', body.ref as string)) {
                return json(422, { message: 'Reference already exists' });
            }
            remoteGit('update-ref', body.ref as string, body.sha as string);
            return json(201, { ref: body.ref });
        }
        if (init.method === 'PATCH' && endpoint.startsWith('refs/')) {
            const ref = endpoint;
            const tip = tryRemoteGit('rev-parse', '--verify', ref);
            if (!tip) return json(422, { message: 'Reference does not exist' });
            if (tryRemoteGit('merge-base', '--is-ancestor', tip, body.sha as string) === undefined) {
                return json(422, { message: 'Update is not a fast forward' });
            }
            remoteGit('update-ref', ref, body.sha as string);
            return json(200, { ref });
        }
        return json(404, { message: 'Not Found' });
    };

    beforeAll(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'apify-publish-pr-testing-'));
        remoteDir = path.join(root, 'remote.git');
        workDir = path.join(root, 'work');
        gitIn(root, ['init', '-q', '--bare', remoteDir]);
        gitIn(root, ['init', '-q', '-b', 'main', workDir]);
        fs.mkdirSync(path.join(workDir, '.github/workflows'), { recursive: true });
        fs.mkdirSync(path.join(workDir, 'src/.github'), { recursive: true });
        fs.writeFileSync(path.join(workDir, '.github/workflows/ci.yaml'), 'on: push\n');
        fs.writeFileSync(path.join(workDir, 'src/main.ts'), 'export {};\n');
        // Only the top-level .github is left out
        fs.writeFileSync(path.join(workDir, 'src/.github/keep'), 'kept\n');
        fs.writeFileSync(path.join(workDir, 'README with spaces.md'), '# Readme\n');
        git('add', '.');
        git('commit', '-q', '-m', 'init');
        git('remote', 'add', 'origin', remoteDir);
        git('push', '-q', 'origin', 'main');
        process.chdir(workDir);
    });

    beforeEach(() => {
        requests = [];
        vi.stubGlobal('fetch', vi.fn(fakeGitHub));
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    afterAll(() => {
        process.chdir(originalCwd);
        fs.rmSync(root, { recursive: true, force: true });
    });

    const createOps = () =>
        createOperations({ apiUrl: 'https://api.example.com', repository: 'org/repo', token: 'token' });

    it('publishes the code without .github through the API, and refuses to overwrite a tip that moved', async () => {
        const ops = createOps();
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
        // GitHub signs a commit made through the API only when the request names no author or committer
        const commitRequest = requests.find((request) => request.endpoint === 'commits')!;
        expect(Object.keys(commitRequest.body).sort()).toStrictEqual(['message', 'parents', 'tree']);

        await expect(ops.push(first, undefined)).resolves.toBe('pushed');
        await expect(ops.fetchTip()).resolves.toBe(first);
        expect(git('ls-tree', '--name-only', first)).toBe('README with spaces.md\nsrc');
        expect(git('rev-parse', `${first}:src`)).toBe(git('rev-parse', 'HEAD:src'));
        // The index and working tree are untouched
        expect(git('status', '--porcelain')).toBe('');
        expect(git('log', '-1', '--format=%B', first)).toContain('Run: 200/1');

        // Creating the branch again must not overwrite the first commit
        const racer = await ops.createCommit(undefined, 'racer');
        await expect(ops.push(racer, undefined)).resolves.toBe('tip-moved');

        // Two runs saw the same tip: the first to move the branch wins, the other sees the tip moved
        const winner = await ops.createCommit(first, 'winner');
        const loser = await ops.createCommit(first, 'loser');
        expect(remoteGit('rev-parse', `${winner}^`)).toBe(first);
        await expect(ops.push(winner, first)).resolves.toBe('pushed');
        await expect(ops.push(loser, first)).resolves.toBe('tip-moved');
        expect(remoteGit('rev-parse', 'refs/heads/apify-test-tools/pr-testing')).toBe(winner);
        await expect(ops.fetchTip()).resolves.toBe(winner);
    });

    it('names the missing permission when the token may not write', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => json(403, { message: 'Resource not accessible by integration' })),
        );
        await expect(createOps().createCommit(undefined, 'message')).rejects.toThrow(
            /HTTP 403\): build-from-fixed-branch needs `contents: write`.*Resource not accessible by integration/,
        );
    });
});
