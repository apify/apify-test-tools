import type * as ApifyClientTypes from 'apify-client';

import { logger } from './logger.js';
import type { BuildData } from './types.js';

/** What the messages name a build by. */
type BuildRef = Pick<BuildData, 'actorFullName' | 'buildId' | 'buildNumber'>;

/**
 * Lines an Apify build logs from a Git source, e.g.
 *   ACTOR: Cloned commit ID: 489ac08746cec45c880236d51bac85d596a9fdcf
 *   ACTOR: Found input schema at default location INPUT_SCHEMA.json
 *   ACTOR: Building container image (cache enabled).
 * The Docker build starts once the source is cloned and its actor.json and schemas passed the platform's checks.
 */
const CLONED_COMMIT_REGEX = /Cloned commit ID: ([0-9a-f]{7,40})\b/;
const DOCKER_BUILD_STARTED_LINE = 'ACTOR: Building container image';

/** Statuses after which a build doesn't change any more. The others are READY, RUNNING, TIMING-OUT and ABORTING. */
const FINISHED_STATUSES = new Set(['SUCCEEDED', 'FAILED', 'TIMED-OUT', 'ABORTED']);

const DEFAULT_POLL_INTERVAL_MS = 3000;

/** The calls on one build that waiting needs, as `apifyClient.build(buildId)` has them. */
type BuildClient = Pick<ReturnType<ApifyClientTypes.ApifyClient['build']>, 'get' | 'log' | 'waitForFinish'>;

type WaitOptions = {
    pollIntervalMs?: number;
    sleep?: (ms: number) => Promise<void>;
};

const defaultSleep = async (ms: number) => {
    await new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
};

/** The end of a build's log, to show why it failed. Never throws: a missing log must not hide the failure itself. */
export const fetchBuildLogTail = async (buildClient: BuildClient, actorFullName: string): Promise<string> => {
    try {
        const log = await buildClient.log().get();
        const tail = log?.split('\n').slice(-40).join('\n');
        return `\n--- BUILD LOG (last 40 lines) ---\n${tail ?? '(empty)'}\n---`;
    } catch (err) {
        return `[${actorFullName}]: Failed to fetch build log: ${err}`;
    }
};

/**
 * Waits until the build starts its Docker build: it has cloned its source, which may then change again, and the
 * platform has checked its actor.json and schemas, so an invalid schema fails here already. Fails when the build fails
 * first, or as soon as it cloned another commit than `expectedCommit`, e.g. because something else changed the branch
 * in between. A build that gets there, or succeeds, without logging the lines (should the log format change) passes
 * with a warning, as a build did before this check existed.
 */
export const waitForDockerBuildToStart = async (
    buildClient: BuildClient,
    { actorFullName, buildId, buildNumber }: BuildRef,
    {
        expectedCommit,
        sourceDescription,
        pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
        sleep = defaultSleep,
    }: WaitOptions & { expectedCommit?: string; sourceDescription?: string } = {},
): Promise<void> => {
    for (;;) {
        // The status first: a finished build has its whole log, so a log read after it can't still miss a line
        const build = await buildClient.get();
        if (!build) throw new Error(`[BUILD][${actorFullName}]: Build ${buildNumber} (${buildId}) no longer exists.`);
        const log = (await buildClient.log().get()) ?? '';
        const clonedCommit = log.match(CLONED_COMMIT_REGEX)?.[1];

        if (
            clonedCommit &&
            expectedCommit &&
            !expectedCommit.startsWith(clonedCommit) &&
            !clonedCommit.startsWith(expectedCommit)
        ) {
            throw new Error(
                `[BUILD][${actorFullName}]: Build ${buildNumber} (${buildId}) built commit ${clonedCommit}, but ` +
                    `${sourceDescription ?? 'the source'} is at ${expectedCommit}. Something else changed it while ` +
                    `this run was building, so the build doesn't have the checked-out code. Run the workflow again.`,
            );
        }

        const dockerBuildStarted = log.includes(DOCKER_BUILD_STARTED_LINE);
        if (dockerBuildStarted || build.status === 'SUCCEEDED') {
            if (!clonedCommit && expectedCommit) {
                logger.warn(
                    `[${actorFullName}]: Build ${buildNumber} (${buildId}) didn't log which commit it cloned, so it ` +
                        'could not be checked.',
                );
            }
            if (!dockerBuildStarted) {
                logger.warn(`[${actorFullName}]: Build ${buildNumber} succeeded without logging its Docker build.`);
            }
            const commit = clonedCommit ? ` from commit ${clonedCommit}` : '';
            logger.info(`[${actorFullName}]: Build ${buildNumber}${commit} passed the source checks`);
            return;
        }

        if (FINISHED_STATUSES.has(build.status)) {
            logger.error(await fetchBuildLogTail(buildClient, actorFullName));
            throw new Error(
                `[BUILD][${actorFullName}]: Build ${buildId} (${buildNumber}) ended with status ${build.status} ` +
                    'before its Docker build started, e.g. on an invalid actor.json or schema. Not continuing with ' +
                    'other builds and tests.',
            );
        }
        await sleep(pollIntervalMs);
    }
};

/** A build that ended without succeeding, or couldn't be read (status `NOT-FOUND`). */
export class BuildDidNotSucceedError extends Error {
    constructor(
        message: string,
        readonly status: string,
    ) {
        super(message);
        this.name = 'BuildDidNotSucceedError';
    }
}

/**
 * Waits until the build finishes, for builds that `build --wait-until docker-build` printed before they had. Fails unless
 * it succeeded.
 */
export const waitForBuildToSucceed = async (
    buildClient: BuildClient,
    { actorFullName, buildId, buildNumber }: BuildRef,
): Promise<void> => {
    logger.info(`[${actorFullName}]: Waiting for build ${buildNumber} to finish`);
    const build = await buildClient.waitForFinish();
    if (!build) {
        throw new BuildDidNotSucceedError(
            `[${actorFullName}]: Can't read build ${buildNumber} (${buildId}) to wait for it. The token the tests run ` +
                'with must be able to read the builds of the Actor.',
            'NOT-FOUND',
        );
    }
    if (build.status !== 'SUCCEEDED') {
        logger.error(await fetchBuildLogTail(buildClient, actorFullName));
        throw new BuildDidNotSucceedError(
            `[${actorFullName}]: Build ${buildNumber} (${buildId}) ended with status ${build.status}.`,
            build.status,
        );
    }
    logger.info(`[${actorFullName}]: Build ${buildNumber} succeeded`);
};
