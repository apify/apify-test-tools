#!/usr/bin/env node
// Copies the checked-out PR code to the pr-testing branch, once no other run is building from it. The test version
// (0.99) of every Actor builds from pr-testing for good (see `apify-test-tools setup-test-version`), so the build
// that follows needs an Apify token that may only build, not change the Actor.
//
//     GITHUB_TOKEN=... PR_NUMBER=123 node .github/scripts/publish-pr-testing.mjs
//
// The workflow runs it right after checkout, before any dependency is installed: it's the only step that gets the
// GitHub token, and after `npm ci` a postinstall script could tamper with later steps of the job.
//
// The lock is the tip of pr-testing itself. Each commit pushed there names the run attempt that pushed it, and the
// lock is held while that attempt's step LOCK_STEP_NAME hasn't finished. It's released when that step ends, however
// it ends, so a cancelled or crashed run never leaves it stuck. Taking it is a compare-and-swap: the branch moves only
// by fast-forward onto a commit whose parent is the tip that was checked, so two runs can't both take it.
//
// What's published is the PR head's tree without .github (see getPrTestingTree), on top of the previous tip. GitHub
// refuses pushes from the workflow token that change workflow files, and pr-testing jumps between unrelated PRs.
// The commit is made through GitHub's API rather than pushed, so that GitHub signs it: organizations can require
// signed commits on every branch, and a commit made with git in CI has no signature. Every object in the tree is
// already on GitHub, as part of the checked-out commit, so nothing is uploaded.
//
// Needs the job's token with `contents: write` (to make the commit and move the branch) and `actions: read` (to see
// whether the holder finished).

import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { getPrTestingTree, PR_TESTING_BRANCH } from '../bin/git.js';
import { GitCommandError, runGitCommand } from '../bin/utils.js';

// The workflow step that holds the lock. The workflow names its build step this way, and only when it publishes.
export const LOCK_STEP_NAME = 'Build (holds the pr-testing lock)';

// A poll is a conditional request (see listJobs), which costs no rate limit while the holder's jobs don't change, so
// polling every second hands the lock over within about a second
const POLL_INTERVAL_MS = 1000;
// How often a waiting run says it's still waiting
const LOG_INTERVAL_MS = 60_000;
const TIMEOUT_MS = 60 * 60_000;

export type RunAttempt = { runId: string; attempt: string };

export type Job = {
    status: string;
    steps?: { name: string; status: string }[];
};

export const formatRunTrailer = ({ runId, attempt }: RunAttempt) => `Run: ${runId}/${attempt}`;

/** The run attempt a pr-testing commit names, or undefined for a commit this script didn't make. */
export const parseRunTrailer = (message: string): RunAttempt | undefined => {
    const match = /^Run: (\d+)\/(\d+)$/m.exec(message);
    return match ? { runId: match[1], attempt: match[2] } : undefined;
};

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
    `${PR_TESTING_BRANCH}: ${repository}#${prNumber} @ ${headSha.slice(0, 7)}\n\nPR-Head: ${headSha}\n${formatRunTrailer(run)}\n`;

/**
 * Whether the run attempt with these jobs still holds the lock. The step that holds it is listed once its job
 * starts: then the lock is held until the step or its job completes. Before that the job is still queued, and the
 * lock is held while any job of the attempt is unfinished, since the holding job may yet start.
 */
export const isLockHeld = (jobs: Job[]): boolean => {
    const holdingJobs = jobs.filter((job) => job.steps?.some((step) => step.name === LOCK_STEP_NAME));
    if (holdingJobs.length > 0) {
        return holdingJobs.some(
            (job) =>
                job.status !== 'completed' &&
                job.steps!.some((step) => step.name === LOCK_STEP_NAME && step.status !== 'completed'),
        );
    }
    return jobs.some((job) => job.status !== 'completed');
};

export interface PublishOperations {
    /** Fetches pr-testing and returns its tip, or undefined when the branch doesn't exist. */
    fetchTip(): Promise<string | undefined>;
    readMessage(commit: string): Promise<string>;
    /**
     * The jobs of a run attempt, or undefined when the run no longer exists. Asks with the ETag of the last answer
     * for the same page, so an unchanged list costs no rate limit: GitHub answers 304 Not Modified, which doesn't count.
     */
    listJobs(run: RunAttempt): Promise<Job[] | undefined>;
    /** Makes the commit to publish, on GitHub: the PR code on top of parent, or a root commit without one. */
    createCommit(parent: string | undefined, message: string): Promise<string>;
    /** Moves pr-testing to commit if its tip is still expectedTip (undefined: still missing), then fetches it. */
    push(commit: string, expectedTip: string | undefined): Promise<'pushed' | 'tip-moved'>;
    sleep(ms: number): Promise<void>;
    now(): number;
    log(message: string): void;
}

/** Waits until pr-testing is free, then pushes the PR code to it. Returns the pushed commit. */
export const publishWithLock = async ({
    ops,
    ownRun,
    message,
    runUrl,
    pollIntervalMs = POLL_INTERVAL_MS,
    logIntervalMs = LOG_INTERVAL_MS,
    timeoutMs = TIMEOUT_MS,
}: {
    ops: PublishOperations;
    ownRun: RunAttempt;
    message: string;
    runUrl: (run: RunAttempt) => string;
    pollIntervalMs?: number;
    logIntervalMs?: number;
    timeoutMs?: number;
}): Promise<string> => {
    const deadline = ops.now() + timeoutMs;
    for (;;) {
        const tip = await ops.fetchTip();
        const holder = tip === undefined ? undefined : parseRunTrailer(await ops.readMessage(tip));
        const isOwn = holder?.runId === ownRun.runId && holder.attempt === ownRun.attempt;
        // While the holder holds the lock, nobody else can push, so only its jobs need polling, not the tip. Once
        // it's free, the push below is a compare-and-swap against the tip seen above: if another waiting run pushed
        // first, the push fails and the loop finds the new holder.
        let lastLogAt: number | undefined;
        while (holder && !isOwn) {
            const jobs = await ops.listJobs(holder);
            if (!jobs || !isLockHeld(jobs)) break;
            if (ops.now() >= deadline) {
                throw new Error(
                    `Gave up after ${Math.round(timeoutMs / 60_000)} min waiting for ${PR_TESTING_BRANCH}, ` +
                        `still held by ${runUrl(holder)}. Re-run this job once that run has built.`,
                );
            }
            if (lastLogAt === undefined || ops.now() - lastLogAt >= logIntervalMs) {
                ops.log(`Waiting for ${PR_TESTING_BRANCH}, held by ${runUrl(holder)}`);
                lastLogAt = ops.now();
            }
            await ops.sleep(pollIntervalMs);
        }
        const commit = await ops.createCommit(tip, message);
        if ((await ops.push(commit, tip)) === 'pushed') {
            ops.log(`Pushed ${commit} to ${PR_TESTING_BRANCH}`);
            return commit;
        }
        ops.log(`Another run pushed to ${PR_TESTING_BRANCH} first, checking again`);
    }
};

const PERMISSION_HINT =
    'use-pr-testing-branch needs `contents: write` and `actions: read` in the `permissions` of the job that ' +
    'calls the workflow';

type TreeEntry = { mode: string; type: string; sha: string; path: string };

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
 * The git and GitHub API side of publishWithLock. authHeader is the HTTP Authorization header git sends to
 * serverUrl, passed through the environment so it never shows in a command line or in .git/config; leave it out
 * for a remote that needs none.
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
    // The last answer for each jobs page, by URL, for conditional requests
    const jobPages = new Map<string, { etag: string; body: { jobs: Job[]; total_count: number } }>();
    const authEnv: Record<string, string> =
        authHeader && serverUrl
            ? {
                  GIT_CONFIG_COUNT: '1',
                  GIT_CONFIG_KEY_0: `http.${serverUrl}/.extraheader`,
                  GIT_CONFIG_VALUE_0: `AUTHORIZATION: ${authHeader}`,
              }
            : {};
    const apiHeaders = {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
    };

    /** Sends a write to the repository's Git database API, and returns the status and the parsed body. */
    const writeGitData = async (method: 'POST' | 'PATCH', endpoint: string, body: unknown, operation: string) => {
        const response = await fetch(`${apiUrl}/repos/${repository}/git/${endpoint}`, {
            method,
            headers: { ...apiHeaders, 'Content-Type': 'application/json' },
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
                await runGitCommand(['fetch', '--no-tags', remote, `+refs/heads/${PR_TESTING_BRANCH}:${remoteRef}`], {
                    env: authEnv,
                    operation: `fetch ${PR_TESTING_BRANCH}`,
                });
            } catch (error) {
                if (error instanceof GitCommandError && /couldn't find remote ref/i.test(error.gitError)) {
                    return undefined;
                }
                throw error;
            }
            return runGitCommand(['rev-parse', '--verify', `${remoteRef}^{commit}`]);
        },
        readMessage: async (commit) => runGitCommand(['log', '-1', '--format=%B', commit]),
        listJobs: async ({ runId, attempt }) => {
            const jobs: Job[] = [];
            for (let page = 1; ; page++) {
                const url = `${apiUrl}/repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`;
                const cached = jobPages.get(url);
                const response = await fetch(url, {
                    headers: { ...apiHeaders, ...(cached && { 'If-None-Match': cached.etag }) },
                });
                let body: { jobs: Job[]; total_count: number };
                if (response.status === 304 && cached) {
                    ({ body } = cached);
                } else {
                    if (response.status === 404) return undefined;
                    if (response.status === 401 || response.status === 403) {
                        throw new Error(
                            `Can't read the jobs of run ${runId} (HTTP ${response.status}): ${PERMISSION_HINT}`,
                        );
                    }
                    if (!response.ok) throw new Error(`Can't read the jobs of run ${runId}: HTTP ${response.status}`);
                    body = (await response.json()) as { jobs: Job[]; total_count: number };
                    const etag = response.headers.get('etag');
                    if (etag) jobPages.set(url, { etag, body });
                }
                jobs.push(...body.jobs);
                if (body.jobs.length < 100 || jobs.length >= body.total_count) return jobs;
            }
        },
        createCommit: async (parent, message) => {
            const tree = await getPrTestingTree('HEAD');
            // The top-level entries are enough: GitHub has every subtree and file they point to
            const created = await writeGitData(
                'POST',
                'trees',
                { tree: await readTopLevelEntries(tree) },
                `make the ${PR_TESTING_BRANCH} tree`,
            );
            if (!created.ok) throw new Error(`Can't make the ${PR_TESTING_BRANCH} tree: ${created.message}`);
            // `build --source-branch` checks that the branch holds exactly this tree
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
            // `build --source-branch` compares the checked-out code with this ref
            await runGitCommand(['fetch', '--no-tags', remote, commit], {
                env: authEnv,
                operation: `fetch ${commit} from ${PR_TESTING_BRANCH}`,
            });
            await runGitCommand(['update-ref', remoteRef, commit]);
            return 'pushed';
        },
        sleep: async (ms) =>
            new Promise((resolve) => {
                setTimeout(resolve, ms);
            }),
        now: () => Date.now(),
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
    const serverUrl = requireEnv('GITHUB_SERVER_URL');
    const repository = requireEnv('GITHUB_REPOSITORY');
    const ownRun = { runId: requireEnv('GITHUB_RUN_ID'), attempt: requireEnv('GITHUB_RUN_ATTEMPT') };
    const headSha = await runGitCommand(['rev-parse', 'HEAD']);

    await publishWithLock({
        ops: createOperations({
            serverUrl,
            authHeader: `basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
            apiUrl: requireEnv('GITHUB_API_URL'),
            repository,
            token,
        }),
        ownRun,
        message: formatCommitMessage({ repository, prNumber: requireEnv('PR_NUMBER'), headSha, run: ownRun }),
        runUrl: ({ runId, attempt }) => `${serverUrl}/${repository}/actions/runs/${runId}/attempts/${attempt}`,
    });
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error: unknown) => {
        console.error(error instanceof Error ? error.message : error);
        process.exit(1);
    });
}
