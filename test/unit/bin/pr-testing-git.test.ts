import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { assertBranchHoldsHead, getTreeWithoutGithubDir, isSameGitSource } from '../../../bin/git.js';

describe('isSameGitSource', () => {
    it('matches the same repository and branch in another URL form', () => {
        expect(
            isSameGitSource(
                'https://github.com/Org/Repo.git#apify-test-tools/pr-testing:actors/a',
                'git@github.com:org/repo#apify-test-tools/pr-testing:actors/a',
            ),
        ).toBe(true);
    });

    it.each([
        ['another branch', 'git@github.com:org/repo#feature:actors/a'],
        ['another folder', 'git@github.com:org/repo#apify-test-tools/pr-testing:actors/b'],
        ['no folder', 'git@github.com:org/repo#apify-test-tools/pr-testing'],
        ['another repository', 'git@github.com:org/fork#apify-test-tools/pr-testing:actors/a'],
    ])('does not match %s', (_, other) => {
        expect(isSameGitSource(other, 'git@github.com:org/repo#apify-test-tools/pr-testing:actors/a')).toBe(false);
    });

    it('does not match a version without a Git URL', () => {
        expect(isSameGitSource(undefined, 'git@github.com:org/repo#apify-test-tools/pr-testing')).toBe(false);
    });
});

describe('pr-testing trees on a real repository', () => {
    const originalCwd = process.cwd();
    let root: string;
    const git = (...args: string[]) =>
        execFileSync('git', args, {
            cwd: path.join(root, 'work'),
            encoding: 'utf8',
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: 'Test',
                GIT_AUTHOR_EMAIL: 'test@example.com',
                GIT_COMMITTER_NAME: 'Test',
                GIT_COMMITTER_EMAIL: 'test@example.com',
            },
        }).trim();

    beforeAll(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'apify-pr-testing-git-'));
        const workDir = path.join(root, 'work');
        fs.mkdirSync(path.join(workDir, '.github/workflows'), { recursive: true });
        fs.mkdirSync(path.join(workDir, 'actors/a/.github'), { recursive: true });
        fs.writeFileSync(path.join(workDir, '.github/workflows/ci.yaml'), 'on: push\n');
        // Only the top-level .github is left out
        fs.writeFileSync(path.join(workDir, 'actors/a/.github/keep'), 'kept\n');
        git('init', '-q', '-b', 'main');
        git('add', '.');
        git('commit', '-q', '-m', 'init');
        process.chdir(workDir);
    });

    afterAll(() => {
        process.chdir(originalCwd);
        fs.rmSync(root, { recursive: true, force: true });
    });

    it('leaves the top-level .github out of the tree, and nothing else', async () => {
        const tree = await getTreeWithoutGithubDir('HEAD');
        expect(git('ls-tree', '-r', '--name-only', tree)).toBe('actors/a/.github/keep');
        // The index and working tree are untouched
        expect(git('status', '--porcelain')).toBe('');
    });

    it('fails when the branch is not in the local repository', async () => {
        await expect(assertBranchHoldsHead('missing')).rejects.toThrow("origin/missing isn't in the local repository");
    });

    it('passes when the branch holds HEAD as it is, or without .github', async () => {
        git('update-ref', 'refs/remotes/origin/same', 'HEAD');
        await expect(assertBranchHoldsHead('same')).resolves.toBeUndefined();

        const stripped = git('commit-tree', await getTreeWithoutGithubDir('HEAD'), '-m', 'stripped');
        git('update-ref', 'refs/remotes/origin/stripped', stripped);
        await expect(assertBranchHoldsHead('stripped')).resolves.toBeUndefined();
    });

    it('fails when the branch holds other code', async () => {
        const other = git('commit-tree', git('mktree', '--missing'), '-m', 'empty');
        git('update-ref', 'refs/remotes/origin/other', other);
        await expect(assertBranchHoldsHead('other')).rejects.toThrow("doesn't hold the checked-out commit's code");
    });
});
