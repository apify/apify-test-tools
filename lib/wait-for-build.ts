import fs from 'node:fs/promises';
import path from 'node:path';

import type { ApifyClient } from 'apify-client';

import type { ActorBuild } from './types.js';
import { sleep } from './utils.js';

/**
 * The folder where `test` writes `<buildId>.json`, `{ "status": "SUCCEEDED" }` or another status with a `message`, once
 * a build it was given unfinished ends. `test` is then the only one asking the platform, however many test files wait.
 */
export const BUILD_STATUS_DIR_ENV_VAR = 'APIFY_TEST_TOOLS_BUILD_STATUS_DIR';

/**
 * How long a test waits for its Actor's build, on top of its own timeout, which only starts once the build succeeded.
 * The build's own timeout normally ends it first.
 */
export const BUILD_WAIT_TIMEOUT_MS = 60 * 60 * 1000;

const STATUS_FILE_POLL_INTERVAL_MS = 1000;

type BuildStatus = { status: string; message?: string };

const readStatusFile = async (filePath: string): Promise<BuildStatus | undefined> => {
    try {
        return JSON.parse(await fs.readFile(filePath, 'utf8')) as BuildStatus;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
    }
};

const waitForStatusFile = async (statusDir: string, buildId: string, deadline: number): Promise<BuildStatus> => {
    const filePath = path.join(statusDir, `${buildId}.json`);
    for (;;) {
        const status = await readStatusFile(filePath);
        if (status) return status;
        if (Date.now() >= deadline) {
            return {
                status: 'TIMED-OUT',
                message: `No result for the build after ${BUILD_WAIT_TIMEOUT_MS / 60000} min`,
            };
        }
        await sleep(STATUS_FILE_POLL_INTERVAL_MS);
    }
};

/**
 * Waits for a build `ACTOR_BUILDS` lists with `finished: false`. With `BUILD_STATUS_DIR_ENV_VAR`, as `test` sets it,
 * that's reading the status `test` writes; without it, e.g. when Vitest runs on its own, asking the platform. Throws
 * unless the build succeeded.
 */
export const waitForBuild = async (
    { actorFullName, buildId, buildNumber }: ActorBuild & { buildId: string },
    getApifyClient: () => ApifyClient,
    env: NodeJS.ProcessEnv = process.env,
): Promise<void> => {
    const statusDir = env[BUILD_STATUS_DIR_ENV_VAR];
    const deadline = Date.now() + BUILD_WAIT_TIMEOUT_MS;
    let result: BuildStatus;
    if (statusDir) {
        result = await waitForStatusFile(statusDir, buildId, deadline);
    } else {
        const build = await getApifyClient()
            .build(buildId)
            .waitForFinish({ waitSecs: BUILD_WAIT_TIMEOUT_MS / 1000 });
        result = { status: build?.status ?? 'NOT-FOUND' };
    }
    if (result.status !== 'SUCCEEDED') {
        throw new Error(
            `Build ${buildNumber ?? buildId} of Actor "${actorFullName}" ended with status ${result.status}, so its ` +
                `tests can't run${result.message ? `: ${result.message}` : '.'}`,
        );
    }
};

/**
 * One wait per Actor and test file, shared by its tests and their retries: a failed build fails each of them at once.
 */
export const createBuildWaiter = (getApifyClient: (actorFullName: string) => ApifyClient) => {
    const waits = new Map<string, Promise<void>>();
    return async (build: ActorBuild & { buildId: string }): Promise<void> => {
        let wait = waits.get(build.actorFullName);
        if (!wait) {
            wait = waitForBuild(build, () => getApifyClient(build.actorFullName));
            waits.set(build.actorFullName, wait);
        }
        return wait;
    };
};

/** Fails like a Vitest timeout when `promise` takes longer than `timeoutMs`. Zero means no timeout. */
export const withTimeout = async <T>(promise: Promise<T>, timeoutMs: number): Promise<T> => {
    if (!timeoutMs) return promise;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Test timed out in ${timeoutMs}ms.`)), timeoutMs);
    });
    try {
        return await Promise.race([promise, timeout]);
    } finally {
        clearTimeout(timer);
    }
};
