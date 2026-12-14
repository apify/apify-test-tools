import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { logger } from './logger.js';
import type { Commit } from './types.js';
import { GitCommandError, runGitCommand } from './utils.js';
import type { RelativeFile } from './utils/path/repo-relative.js';

export const GIT_FORMAT_SEPARATOR = '»¦«';
const GIT_LOG_FORMAT = ['%H', '%aN<%aE>', '%aD', '%s'].join(GIT_FORMAT_SEPARATOR);

// Lists the changed paths. With rename detection (on by default) a moved file is listed only under its new path,
// so the Actor whose context it left wouldn't count as changed. --no-renames lists it as deleted and added instead.
const LIST_CHANGED_PATHS = ['--name-only', '--no-renames', '-z'];

/**
 * Files that differ between two commits, i.e. changed by the commits in the range (fromRef, toRef]. fromRef's own
 * changes are not included: to include them, pass its parent, `${sha}~` (as getChangedFiles does).
 * Diffing the endpoints, rather than walking a commit list, is what keeps merges right: the oldest commit of a
 * merged branch can predate fromRef, and its changes are already in fromRef.
 */
export const getChangedFilesBetween = async (fromRef: string, toRef: string) => {
    const changedFilesString = await runGitCommand(['diff', ...LIST_CHANGED_PATHS, `${fromRef}..${toRef}`], {
        operation: 'get the list of changed files between commits',
    });

    const changedFiles = changedFilesString.split('\0').filter(Boolean);
    logger.info(`Changed files (up to 50): ${changedFiles.slice(0, 50).join(', ')}`);
    return changedFiles;
};

/**
 * The commit `git diff base...head` compares against: where `head` forked from `base`, or the last commit of `base`
 * that `head` merged in. The diff from it holds only what `head` itself changed, like GitHub's "Files changed" tab.
 * With criss-cross merges there are several such commits and git picks one.
 */
export const getMergeBase = async (base: string, head: string): Promise<string> =>
    runGitCommand(['merge-base', base, head], { operation: `find where ${head} forked from ${base}` });

/** Resolves a ref to a commit, or undefined when it isn't in the local history (e.g. it was force-pushed away). */
export const findCommitSha = async (ref: string): Promise<string | undefined> =>
    runGitCommand(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
        operation: `look up ${ref} in local Git history`,
    }).catch((error: unknown) => {
        // --quiet suppresses Git's error text for a missing commit, but Git still exits with code 1
        if (error instanceof GitCommandError && error.exitCode === 1) return undefined;
        throw error;
    });

/**
 * Commits reachable from toRef but not from fromRef, oldest first: the range (fromRef, toRef], so fromRef itself is
 * not included. To include it, pass its parent, `${sha}~`.
 */
export const getCommitsBetween = async (fromRef: string, toRef: string): Promise<Commit[]> => {
    const output = await runGitCommand(['log', `--pretty=format:${GIT_LOG_FORMAT}`, `${fromRef}..${toRef}`], {
        operation: 'list commits reachable from the source ref but absent from the target ref',
    });
    // An empty range (e.g. `x..x`) prints nothing
    const commits = output.split('\n').filter(Boolean).map(parseCommit);
    commits.reverse();
    return commits;
};

export const parseCommit = (commitString: string): Commit => {
    const splits = commitString.split(GIT_FORMAT_SEPARATOR);
    if (splits.length !== 4) {
        throw new Error(`Failed to parse commit string: ${commitString}`);
    }
    const [sha, author, date, message] = splits;
    return {
        sha,
        author,
        date,
        message,
    };
};

/**
 * Returns the currently checked-out branch. Builds point the Actor version at this branch,
 * so a detached HEAD (no branch to point at) is an error rather than a guess.
 */
export const getCurrentBranch = async (): Promise<string> => {
    const branch = await runGitCommand(['rev-parse', '--abbrev-ref', 'HEAD'], {
        operation: 'determine the checked-out branch',
    });
    if (branch === 'HEAD') {
        throw new Error(
            'Cannot determine the branch to build from: HEAD is detached. Check out the branch you want to build.',
        );
    }
    return branch;
};

/**
 * The branch the PR workflow copies each PR's code to when `use-pr-testing-branch` is on. The test version (0.99)
 * builds from it permanently, so CI only starts builds and never changes the version.
 */
export const PR_TESTING_BRANCH = 'apify-test-tools/pr-testing';

/**
 * The directory left out of what the PR workflow pushes to the pr-testing branch. GitHub refuses pushes from the
 * workflow token that change workflow files, and pr-testing jumps between unrelated PRs whose workflow files
 * differ, so it never holds any. Actor builds don't read it.
 */
export const PR_TESTING_EXCLUDED_DIR = '.github';

/**
 * The tree of a commit without the top-level PR_TESTING_EXCLUDED_DIR: what the PR workflow pushes to pr-testing.
 * Written to the object store through a throwaway index, so neither the working tree nor the real index change.
 */
export const getPrTestingTree = async (ref: string): Promise<string> => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'apify-test-tools-index-'));
    const env = { GIT_INDEX_FILE: path.join(tempDir, 'index') };
    try {
        await runGitCommand(['read-tree', ref], { env, operation: `read the tree of ${ref}` });
        await runGitCommand(['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', PR_TESTING_EXCLUDED_DIR], {
            env,
            operation: `leave ${PR_TESTING_EXCLUDED_DIR} out of the tree of ${ref}`,
        });
        return await runGitCommand(['write-tree'], { env, operation: `write the tree of ${ref}` });
    } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
    }
};

/** The SHA of a commit's tree. */
export const getTreeSha = async (ref: string): Promise<string> =>
    runGitCommand(['rev-parse', '--verify', `${ref}^{tree}`], { operation: `read the tree of ${ref}` });

/**
 * Fails unless the remote-tracking branch `origin/<branch>` holds the checked-out code: its tree is HEAD's, or
 * HEAD's without PR_TESTING_EXCLUDED_DIR, as the PR workflow publishes it. Building from a fixed branch is only
 * right while that branch has the code that is then tested.
 */
export const assertBranchHoldsHead = async (branch: string): Promise<void> => {
    const remoteRef = `refs/remotes/origin/${branch}`;
    const branchTree = await getTreeSha(remoteRef).catch(() => {
        throw new Error(
            `Can't build from branch ${branch}: origin/${branch} isn't in the local repository. ` +
                `Push the checked-out commit to ${branch}, or fetch it, first.`,
        );
    });
    const headTree = await getTreeSha('HEAD');
    if (branchTree === headTree || branchTree === (await getPrTestingTree('HEAD'))) return;
    throw new Error(
        `Can't build from branch ${branch}: origin/${branch} doesn't hold the checked-out commit's code, ` +
            `so the build wouldn't contain what is tested. Push the checked-out commit to ${branch}, or fetch it, first.`,
    );
};

/** Resolves a ref (branch, remote branch, SHA, HEAD, ...) to the full SHA of the commit it points to. */
export const resolveCommitSha = async (ref: string): Promise<string> =>
    runGitCommand(['rev-parse', '--verify', `${ref}^{commit}`], { operation: `resolve ${ref} to a commit` });

/**
 * Reads the repository URL from the `origin` remote, rewritten to the SSH form the Apify platform
 * uses for Git repo sources, e.g. git@github.com:apify-store/google-maps
 */
const getOriginRepoUrl = async (): Promise<string> => {
    const rawUrl = await runGitCommand(['remote', 'get-url', 'origin'], {
        operation: 'read the origin repository URL',
    });
    return rawUrl.replace(/^https:\/\/github\.com\//, 'git@github.com:');
};

/**
 * Picks the repo URL to build from. By default it's the `origin` remote, and runBuilds then checks it against
 * each Actor's default version, so a fork or mirror remote can't repoint a published Actor. An explicit
 * --repo-url skips that check: passing it is how you move an Actor to another repository on purpose.
 */
export const resolveRepoUrl = async (explicitRepoUrl: string | undefined) => ({
    repoUrl: explicitRepoUrl ?? (await getOriginRepoUrl()),
    shouldVerifyRepoUrl: explicitRepoUrl === undefined,
});

/**
 * Makes repo URLs comparable regardless of their form. All of these normalize to `github.com/org/repo`:
 * - git@github.com:org/repo.git
 * - https://github.com/org/repo
 * - ssh://git@github.com/org/repo#master:actors/foo (Actor versions carry a `#branch:folder` fragment)
 */
export const normalizeRepoUrl = (repoUrl: string): string => {
    return repoUrl
        .trim()
        .split('#')[0]
        .replace(/^[a-z+]+:\/\//i, '')
        .replace(/^[^@/]+@/, '')
        .replace(':', '/')
        .replace(/\/+$/, '')
        .replace(/\.git$/, '')
        .toLowerCase();
};

/**
 * Whether two Git repo sources build the same code: the same repository, in whatever URL form, and the same
 * `#branch:folder`.
 */
export const isSameGitSource = (first: string | undefined, second: string): boolean =>
    first !== undefined &&
    normalizeRepoUrl(first) === normalizeRepoUrl(second) &&
    (first.split('#')[1] ?? '') === (second.split('#')[1] ?? '');

/**
 * Web link to a commit, e.g. https://github.com/apify-store/google-maps/commit/<sha>. Null for hosts other than
 * GitHub, whose commit pages live under other paths.
 */
export const getCommitUrl = (repoUrl: string, sha: string): string | null => {
    const repository = normalizeRepoUrl(repoUrl);
    return repository.startsWith('github.com/') ? `https://${repository}/commit/${sha}` : null;
};

/** Repository name from its URL, e.g. `google-maps` for git@github.com:apify-store/google-maps.git */
export const getRepoName = (repoUrl: string): string => {
    return normalizeRepoUrl(repoUrl).split('/').pop()!;
};

// Sent by e.g. GitHub as the "before" commit of a push that created the branch
const ZERO_SHA_REGEX = /^0{40}$/;

/**
 * Validates the base commit of a release: the last commit whose changes are already released.
 * Accepts any ref Git resolves to a commit (a SHA, a short SHA, `HEAD~1`) and returns the full SHA.
 * Unlike the PR path (getCommits), there is no lenient fallback. Falling back to "everything"
 * would rebuild the latest build of every Actor and post it to Slack, so every problem is an error.
 */
export const resolveReleaseBaseCommit = async (baseCommit: string, head = 'HEAD'): Promise<string> => {
    if (ZERO_SHA_REGEX.test(baseCommit)) {
        throw new Error(
            `Base commit is ${baseCommit}, which means the branch was just created and there is no previous release to diff against. ` +
                `Rerun with the base commit set to the last commit before the changes you want to release.`,
        );
    }
    const sha = await findCommitSha(baseCommit);
    if (!sha) {
        throw new Error(
            `Base commit ${baseCommit} is not in the local git history. Either it is not a valid commit, the checkout ` +
                `is shallow (fetch the full history, e.g. fetch-depth: 0 in actions/checkout) or the branch was force-pushed.`,
        );
    }
    // git merge-base A B outputs the common ancestor. If that equals A, then A is an ancestor of B.
    const mergeBase = await runGitCommand(['merge-base', sha, head], {
        operation: `check whether the release base commit is an ancestor of ${head}`,
    }).catch((error: unknown) => {
        if (error instanceof GitCommandError && error.exitCode === 1) return '';
        throw error;
    });
    if (mergeBase !== sha) {
        throw new Error(
            `Base commit ${sha} is not an ancestor of ${head}, most likely because the branch was force-pushed. ` +
                `The changed files cannot be determined reliably. Rerun with the base commit set to an ancestor of ${head} ` +
                `from before the changes you want to release.`,
        );
    }
    return sha;
};

/** Returns additions to the selected Actors' resolved changelogs, or null if none changed. Shared paths count once. */
export const getChangelogAdditions = async (
    fromRef: string,
    toRef: string,
    changedFiles: string[],
    changelogFiles: RelativeFile[],
): Promise<string | null> => {
    const paths = [...new Set(changelogFiles.map((file) => file.path))].filter((file) => changedFiles.includes(file));
    if (!paths.length) {
        return null;
    }
    const diff = await runGitCommand(['--literal-pathspecs', 'diff', '--no-renames', fromRef, toRef, '--', ...paths], {
        operation: 'read changelog changes since the last release',
    });

    const added: string[] = [];
    let inHunk = false;
    for (const line of diff.split('\n')) {
        if (line.startsWith('diff --git ')) inHunk = false;
        if (line.startsWith('@@ ')) inHunk = true;
        if (inHunk && line.startsWith('+')) {
            added.push(line.slice(1).trim());
        }
    }
    return added.join('\n').trim();
};
