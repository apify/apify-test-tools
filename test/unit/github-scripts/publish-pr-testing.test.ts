import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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

    it('pushes on top of the tip, whoever pushed it', async () => {
        const ops = makeOps({ tip: 'tip-sha' });
        await publish({ ops, message: 'message' });
        expect(ops.createCommit).toHaveBeenCalledWith('tip-sha', 'message');
        expect(ops.push).toHaveBeenCalledWith('new-sha', 'tip-sha');
    });

    it('fails, rather than retrying, when the tip moved: only the queued job should push there', async () => {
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
        expect(git('log', '-1', '--format=%B', first)).toContain('Run: 200/1');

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
