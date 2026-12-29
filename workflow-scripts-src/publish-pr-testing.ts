#!/usr/bin/env node
// Copies the checked-out PR code to the pr-testing branch. The test version (0.99) of every Actor builds from
// pr-testing for good, so the build that follows needs an Apify token that may only build, not change the Actor.
//
//     GITHUB_TOKEN=... PR_NUMBER=123 node .github/scripts/publish-pr-testing.mjs
//
// Only one run at a time may use pr-testing: from this push until its builds have cloned the branch. The workflow
// sees to that, not this script: it runs this in the platformBuild job, whose concurrency group with `queue: max`
// makes GitHub run that job one run at a time and queue the others. So this script never waits. Moving the branch
// is still a compare-and-swap (a fast-forward-only update onto a commit whose parent is the tip it fetched): if
// something outside the queue moved it in between, this run fails instead of silently overwriting the code another
// build may be cloning.
//
// What's published is the PR head's tree without .github (see getTreeWithoutGithubDir), on top of the previous tip. GitHub
// refuses changes from the workflow token to workflow files, and pr-testing jumps between unrelated PRs. Each commit
// names its PR, the PR's head and the run that made it, so `git log` of the branch shows what every build of 0.99
// contained.
//
// The commit is made through GitHub's API rather than pushed, so that GitHub signs it: organizations can require
// signed commits on every branch, and a commit made with git in CI has no signature. Every object in the tree is
// already on GitHub, as part of the checked-out commit, so nothing is uploaded.
//
// Needs the job's token with `contents: write`, to make the commit and move the branch.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { GitCommandError, runGitCommand } from '../bin/utils.js';

/**
 * The branch each PR's code is copied to when `build-from-fixed-branch` is on. The workflow names it too, for
 * `build --source-branch`.
 */
const PR_TESTING_BRANCH = 'apify-test-tools/pr-testing';

type RunAttempt = { runId: string; attempt: string };

export const formatCommitMessage = ({
    repository,
    prNumber,
    headSha,
    run,
}: {
    repository: string;
    prNumber: string;
    headSha: string;
    run: RunAttempt;
}) =>
    `${PR_TESTING_BRANCH}: ${repository}#${prNumber} @ ${headSha.slice(0, 7)}\n\n` +
    `PR-Head: ${headSha}\nRun: ${run.runId}/${run.attempt}\n`;

export interface PublishOperations {
    /** Fetches the tip of pr-testing and returns it, or undefined when the branch doesn't exist. */
    fetchTip(): Promise<string | undefined>;
    /** Makes the commit to publish, on GitHub: the PR code on top of parent, or a root commit without one. */
    createCommit(parent: string | undefined, message: string): Promise<string>;
    /** Moves pr-testing to commit if its tip is still expectedTip (undefined: still missing). */
    push(commit: string, expectedTip: string | undefined): Promise<'pushed' | 'tip-moved'>;
    log(message: string): void;
}

/** Publishes the PR code to pr-testing, on top of its tip. Returns the new commit. */
export const publish = async ({ ops, message }: { ops: PublishOperations; message: string }): Promise<string> => {
    const tip = await ops.fetchTip();
    const commit = await ops.createCommit(tip, message);
    if ((await ops.push(commit, tip)) === 'tip-moved') {
        throw new Error(
            `${PR_TESTING_BRANCH} moved while this run was publishing to it. Only the platformBuild job, which ` +
                `GitHub runs one run at a time, should move it: check what else does, then re-run this job.`,
        );
    }
    ops.log(`Published ${commit} to ${PR_TESTING_BRANCH}`);
    return commit;
};

const PERMISSION_HINT =
    'build-from-fixed-branch needs `contents: write` in the `permissions` of the job that calls the workflow';

type TreeEntry = { mode: string; type: string; sha: string; path: string };

/**
 * The tree of a commit without its top-level .github. Written to the object store through a throwaway index, so
 * neither the working tree nor the real index change.
 */
const getTreeWithoutGithubDir = async (ref: string): Promise<string> => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'apify-test-tools-index-'));
    const env = { GIT_INDEX_FILE: path.join(tempDir, 'index') };
    try {
        await runGitCommand(['read-tree', ref], { env, operation: `read the tree of ${ref}` });
        await runGitCommand(['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', '.github'], {
            env,
            operation: `leave .github out of the tree of ${ref}`,
        });
        return await runGitCommand(['write-tree'], { env, operation: `write the tree of ${ref}` });
    } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
    }
};

/** The entries at the top of a tree, as GitHub's create-a-tree endpoint takes them. */
const readTopLevelEntries = async (tree: string): Promise<TreeEntry[]> => {
    const output = await runGitCommand(['ls-tree', '-z', tree], { operation: `list the tree ${tree}` });
    return output
        .split('\0')
        .filter(Boolean)
        .map((line) => {
            const [info, ...pathParts] = line.split('\t');
            const [mode, type, sha] = info.split(' ');
            return { mode, type, sha, path: pathParts.join('\t') };
        });
};

/**
 * The git and GitHub API side of publish. authHeader is the HTTP Authorization header git sends to serverUrl,
 * passed through the environment so it never shows in a command line or in .git/config; leave it out for a remote
 * that needs none.
 */
export const createOperations = ({
    remote = 'origin',
    serverUrl,
    authHeader,
    apiUrl,
    repository,
    token,
}: {
    remote?: string;
    serverUrl?: string;
    authHeader?: string;
    apiUrl?: string;
    repository?: string;
    token?: string;
}): PublishOperations => {
    const remoteRef = `refs/remotes/${remote}/${PR_TESTING_BRANCH}`;
    const authEnv: Record<string, string> =
        authHeader && serverUrl
            ? {
                  GIT_CONFIG_COUNT: '1',
                  GIT_CONFIG_KEY_0: `http.${serverUrl}/.extraheader`,
                  GIT_CONFIG_VALUE_0: `AUTHORIZATION: ${authHeader}`,
              }
            : {};

    /** Sends a write to the repository's Git database API, and returns the status and the parsed body. */
    const writeGitData = async (method: 'POST' | 'PATCH', endpoint: string, body: unknown, operation: string) => {
        const response = await fetch(`${apiUrl}/repos/${repository}/git/${endpoint}`, {
            method,
            headers: {
                Accept: 'application/vnd.github+json',
                Authorization: `Bearer ${token}`,
                'X-GitHub-Api-Version': '2022-11-28',
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
        });
        const text = await response.text();
        let parsed: { sha?: string; message?: string } = {};
        try {
            parsed = JSON.parse(text) as typeof parsed;
        } catch {
            // Not JSON: the error below quotes the text
        }
        if (response.status === 401 || response.status === 403 || response.status === 404) {
            throw new Error(
                `Can't ${operation} (HTTP ${response.status}): ${PERMISSION_HINT}. ${parsed.message ?? text}`,
            );
        }
        return { status: response.status, ok: response.ok, sha: parsed.sha, message: parsed.message ?? text };
    };

    return {
        fetchTip: async () => {
            try {
                // Only the tip: the new commit needs it as its parent, not the branch's whole history
                await runGitCommand(
                    ['fetch', '--no-tags', '--depth=1', remote, `+refs/heads/${PR_TESTING_BRANCH}:${remoteRef}`],
                    { env: authEnv, operation: `fetch ${PR_TESTING_BRANCH}` },
                );
            } catch (error) {
                if (error instanceof GitCommandError && /couldn't find remote ref/i.test(error.gitError)) {
                    return undefined;
                }
                throw error;
            }
            return runGitCommand(['rev-parse', '--verify', `${remoteRef}^{commit}`]);
        },
        createCommit: async (parent, message) => {
            const tree = await getTreeWithoutGithubDir('HEAD');
            // The top-level entries are enough: GitHub has every subtree and file they point to
            const created = await writeGitData(
                'POST',
                'trees',
                { tree: await readTopLevelEntries(tree) },
                `make the ${PR_TESTING_BRANCH} tree`,
            );
            if (!created.ok) throw new Error(`Can't make the ${PR_TESTING_BRANCH} tree: ${created.message}`);
            // The builds must get exactly the code that is then tested
            if (created.sha !== tree) {
                throw new Error(`GitHub made the ${PR_TESTING_BRANCH} tree ${created.sha}, expected ${tree}`);
            }
            // No author or committer: GitHub then makes the commit as the token's bot and signs it
            const commit = await writeGitData(
                'POST',
                'commits',
                { message, tree, parents: parent === undefined ? [] : [parent] },
                `make the ${PR_TESTING_BRANCH} commit`,
            );
            if (!commit.ok || !commit.sha) {
                throw new Error(`Can't make the ${PR_TESTING_BRANCH} commit: ${commit.message}`);
            }
            return commit.sha;
        },
        push: async (commit, expectedTip) => {
            // Creating a branch fails if it exists, and an update without force only fast-forwards: commit's parent
            // is expectedTip, so the update fails if the tip moved
            const result =
                expectedTip === undefined
                    ? await writeGitData(
                          'POST',
                          'refs',
                          { ref: `refs/heads/${PR_TESTING_BRANCH}`, sha: commit },
                          `create ${PR_TESTING_BRANCH}`,
                      )
                    : await writeGitData(
                          'PATCH',
                          `refs/heads/${PR_TESTING_BRANCH}`,
                          { sha: commit, force: false },
                          `update ${PR_TESTING_BRANCH}`,
                      );
            if (!result.ok) {
                if (result.status === 422 && /already exists|not a fast.forward|does not exist/i.test(result.message)) {
                    return 'tip-moved';
                }
                throw new Error(`Can't move ${PR_TESTING_BRANCH} to ${commit}: ${result.message}`);
            }
            return 'pushed';
        },
        log: (message) => console.error(message),
    };
};

const requireEnv = (name: string): string => {
    const value = process.env[name];
    if (!value) throw new Error(`${name} is not set`);
    return value;
};

const main = async () => {
    const token = requireEnv('GITHUB_TOKEN');
    const repository = requireEnv('GITHUB_REPOSITORY');
    const run = { runId: requireEnv('GITHUB_RUN_ID'), attempt: requireEnv('GITHUB_RUN_ATTEMPT') };
    const headSha = await runGitCommand(['rev-parse', 'HEAD']);

    const commit = await publish({
        ops: createOperations({
            serverUrl: requireEnv('GITHUB_SERVER_URL'),
            authHeader: `basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
            apiUrl: requireEnv('GITHUB_API_URL'),
            repository,
            token,
        }),
        message: formatCommitMessage({ repository, prNumber: requireEnv('PR_NUMBER'), headSha, run }),
    });
    // For `build --source-commit`, which checks that Apify cloned this commit
    await fs.appendFile(requireEnv('GITHUB_OUTPUT'), `commit=${commit}\n`);
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error: unknown) => {
        console.error(error instanceof Error ? error.message : error);
        process.exit(1);
    });
}
