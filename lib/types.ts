import type { ActorCallOptions, TaskCallOptions } from 'apify-client';
import type { Assertion, TestOptions } from 'vitest';
import z from 'zod';

import { testTargetSchema } from './test-target.js';

export const actorBuildsSchema = z.array(
    testTargetSchema.extend({
        /** The env var holding the token the Actor's tests run with */
        testTokenEnvVar: z.string().optional(),
    }),
);

/** An Actor the CLI lists in `ACTOR_BUILDS`, with the build to test or, without one, on its default build */
export type ActorBuild = z.infer<typeof actorBuildsSchema>[number];

export type RunOptions<T> = {
    input?: T;
    options?: Omit<ActorCallOptions, 'timeout'> & {
        /**
         * Timeout for the actor run in seconds. Zero value means there is no timeout.
         * - If `undefined`, the run uses timeout of the default Actor run configuration.
         *
         * @default 3540 // 59 minutes (finish the run before the test)
         */
        timeout?: number;
    };
    prefilledInput?: boolean;
    /**
     * If you specify `runId`, all the other options will be ignored and this run's data will
     * be downloaded instead.
     *
     * This is usefull for testing your tests on existing runs
     */
    runId?: string;
};

export type RunTaskOptions<T = unknown> = {
    /** Each supplied top-level key replaces its saved value in full. */
    input?: T extends object ? Partial<T> : Record<string, unknown>;
    options?: Omit<TaskCallOptions, 'build'>;
    /** Reuse an existing run without starting the Task. All other options are ignored. */
    runId?: string;
};

export type Dataset<T> = {
    items: T[];
};

export type OpenInterval =
    | {
          min: number;
          max?: undefined;
      }
    | {
          min?: undefined;
          max: number;
      };

export type ClosedInterval = {
    min: number;
    max: number;
};

export type Interval = number | OpenInterval | ClosedInterval;

export type ToFinishWithOptionsWithDefaults = {
    status: RunStatus;
    /** Run duration in milliseconds */
    duration: Interval | null;
    /**
     * Failed requests in the crawler statistics. Set it to `null` for an Actor without crawler statistics, e.g. one
     * that doesn't use a Crawlee crawler, or the check fails.
     *
     * @default 0
     */
    failedRequests: Interval | null;
    /** Request retries in the crawler statistics, summed over every request */
    requestsRetries: Interval | null;
    /**
     * What must not appear in the log: a string in, or a regular expression matching, any of its lines.
     * The defaults match a `ReferenceError` or `TypeError` the way JavaScript prints one.
     */
    forbiddenLogs: (string | RegExp)[];
    /** The most retries any single request needed, from the crawler statistics */
    maxRetriesPerRequest: number | null;
    /**
     * The key-value store record, or records, with the crawler statistics the checks above read. With more than one,
     * e.g. for a run with several crawlers, the checks read their sum. A record that doesn't exist fails the checks.
     *
     * By default, every record whose key starts with `SDK_CRAWLER_STATISTICS_` or `CRAWLEE_CRAWLER_STATISTICS_`,
     * summed. Without any, the checks fail.
     */
    statisticsKeys: string | string[] | undefined;
    /**
     * Also fail on any charged event that `chargedEventCounts` doesn't list.
     *
     * @default false
     */
    strictChargedEventCounts: boolean;
};

export type ToFinishWithOptions<PpeEvent extends string> = Partial<ToFinishWithOptionsWithDefaults> & {
    datasetItemCount: Interval;
    /**
     * Expected charged (pay-per-event) event counts, each an exact number or an `Interval`. Only the events listed are
     * checked, and an event that was never charged counts as 0, so `0` asserts it wasn't. With
     * `strictChargedEventCounts`, any other charged event fails the check too.
     *
     * Example
     * ```ts
     * chargedEventCounts: {
     *   'actor-start': 1,
     *   'item-pushed': { min: 10, max: 20 },
     * }
     * ```
     */
    chargedEventCounts?: Record<PpeEvent, Interval>;
};

/**
 * The crawler statistics of a run, summed over the records read: the counters that add up across crawlers. A single
 * record's other fields, like its timestamps, are in the key-value store, see `getKeyValueStoreClient()`.
 */
export type CrawlerStatistics = {
    /** The keys of the records summed */
    keys: string[];
    requestsFinished: number;
    requestsFailed: number;
    /** Retries over all requests */
    requestsRetries: number;
    /** How many requests needed each number of retries: `[3, 1]` is three requests without a retry and one with one */
    requestRetryHistogram: number[];
    /** The most retries any single request needed */
    maxRetriesPerRequest: number;
    requestTotalFinishedDurationMillis: number;
    requestTotalFailedDurationMillis: number;
};

/** A statistics record as a Crawlee crawler persists it */
export type CrawlerStatisticsRecord = {
    requestsFinished: number;
    requestsFailed: number;
    requestsRetries: number;
    requestsFailedPerMinute: number;
    requestsFinishedPerMinute: number;
    requestMinDurationMillis: number;
    requestMaxDurationMillis: number;
    requestRetryHistogram: number[];
    requestTotalFailedDurationMillis: number;
    requestTotalFinishedDurationMillis: number;
    crawlerStartedAt: string;
    crawlerFinishedAt: string;
    statsPersistedAt: string;
    crawlerRuntimeMillis: number;
    crawlerLastStartTimestamp: number;
};

export type RunStatus =
    | 'SUCCEEDED'
    | 'READY'
    | 'RUNNING'
    | 'FAILED'
    | 'ABORTING'
    | 'ABORTED'
    | 'TIMING-OUT'
    | 'TIMED-OUT';

export interface ActorMatchers<R extends void | Promise<void> = void> {
    toBeArray: () => R;
    toBeBoolean: () => R;
    toBeEmptyArray: () => R;
    toBeNonEmptyArray: () => R;
    toBeNonEmptyString: () => R;
    toBeNumber: () => R;
    toBeFalse: () => R;
    toBeTrue: () => R;
    toBeNonEmptyObject: () => R;
    toBeObject: () => R;
    toBeString: () => R;
    toBeWholeNumber: () => R;
    toBeWithinRange: (lower: number, upper: number) => R;
    /**
     * Validates the following properties of a run:
     * - `status` (default: `SUCCEEDED`)
     * - `datasetItemCount` (required)
     * - `failedRequests` (default: `0`), from the crawler statistics: every crawler's, or those in `statisticsKeys`.
     *   `null` for an Actor without crawler statistics
     * - `forbiddenLogs` (default: a thrown `ReferenceError` or `TypeError`)
     * - `duration`, `requestsRetries`, `maxRetriesPerRequest`, `chargedEventCounts` (not checked by default)
     */
    toFinishWith: <PpeEvent extends string>(options: ToFinishWithOptions<PpeEvent>) => Promise<R>;
    toStartWith: (prefix: string) => R;
    hard: <T>(actual: T, message?: string) => Assertion<void, T>;
}

export type ActorTestOptions = Omit<TestOptions, 'retry' | 'timeout'> & {
    /**
     * Times to retry the test if fails. Useful for making flaky tests more stable.
     * When retries is up, the last test error will be thrown.
     *
     * @default 1
     */
    // we are just extending the docs here to replace the default value, otherwise it's the exact same
    retry?: TestOptions['retry'];
    /**
     * Timeout for the test in milliseconds. Zero value means there is no timeout.
     * - If `undefined`, the run uses timeout of the default test configuration.
     *
     * @default 60 * 60 * 1000 // 1 hour
     */
    timeout?: ActorCallOptions['timeout'];
};

declare module 'vitest' {
    // eslint-disable-next-line @typescript-eslint/no-empty-object-type, @typescript-eslint/no-unused-vars
    interface Assertion<R extends void | Promise<void> = void, T = unknown> extends ActorMatchers<R> {}
    // eslint-disable-next-line @typescript-eslint/no-empty-object-type, @typescript-eslint/no-unused-vars
    interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown> extends ActorMatchers<R> {}
    // eslint-disable-next-line @typescript-eslint/no-empty-object-type
    interface AsymmetricMatchersContaining extends ActorMatchers {}
}
