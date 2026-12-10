import type { Actor, ActorCallOptions, ActorRun, ActorRunListItem } from 'apify-client';
import { ApifyClient } from 'apify-client';
import type { SuiteFactory, TestContext, TestFunction } from 'vitest';
import { afterAll, describe as vitestDescribe, ExpectStatic, test as vitestTest } from 'vitest';

import { RUN_GENERAL_ACCESS } from '@apify/consts';

import {
    buildActor,
    buildActorForLocalRuns,
    type DefinedActor,
    pruneBuilds,
    removeLocalRuns,
    runActorLocally,
    runOptionsOf,
    tokenOf,
} from './ad-hoc-actor.js';
import {
    ACTOR_FULL_NAME_REGEX,
    DATASET_SYNC_DELAY_MS,
    DEFAULT_TEST_ACTOR_TIMEOUT_SECS,
    DEFAULT_TEST_RUN_DURATION_MS,
    LOCAL_RUNS_ON_ENV_VAR,
} from './consts.js';
import { extendExpect } from './extend-expect.js';
import { type RunOutcome, RunTestResult } from './run-test-result.js';
import type { ActorBuild, ActorTestOptions, RunOptions, Runtime } from './types.js';
import { getActorPrefilledInput, sleep } from './utils.js';

const ACTOR_BUILDS = 'ACTOR_BUILDS';
let actorBuilds: ActorBuild[] = [];
try {
    const actorBuildsEnv = process.env[ACTOR_BUILDS];
    if (actorBuildsEnv) {
        actorBuilds = JSON.parse(actorBuildsEnv);
        if (!Array.isArray(actorBuilds)) {
            throw new Error(`${ACTOR_BUILDS} env variable should contain a JSON array, got ${typeof actorBuilds}`);
        }
    }
} catch (err) {
    throw new Error(`Failed to parse actor builds: ${err}`);
}

const config = new Map(actorBuilds.map((build) => [build.actorFullName, build]));

export { ExpectStatic };

const apifyClients = new Map<string, ApifyClient>();

/**
 * The client an Actor's tests run with: the token in the env var listed with the Actor in `ACTOR_BUILDS`, which `test`
 * takes from `testTokenEnvVar` in `apify-test-tools.config.json`. It throws inside the test, so an Actor without its
 * token fails only its own tests, and the other Actors' tests still run.
 */
const getApifyClient = (actorFullName: string): ApifyClient => {
    const testTokenEnvVar = config.get(actorFullName)?.testTokenEnvVar;
    if (!testTokenEnvVar) {
        throw new Error(
            `ACTOR_BUILDS names no testTokenEnvVar for Actor "${actorFullName}", so its tests have no token to run with.`,
        );
    }
    const token = process.env[testTokenEnvVar];
    if (!token) {
        throw new Error(`${testTokenEnvVar} is not set. The tests of Actor "${actorFullName}" need it.`);
    }
    return clientWithToken(token);
};

const clientWithToken = (token: string): ApifyClient => {
    if (!apifyClients.has(token)) apifyClients.set(token, new ApifyClient({ token }));
    return apifyClients.get(token)!;
};

const DEFAULT_TEST_OPTIONS: ActorTestOptions = {
    // we want to run tests concurrently
    concurrent: true,
    // test should finish within 1 hour
    timeout: DEFAULT_TEST_RUN_DURATION_MS,
    retry: 1,
};

/**
 * Platform tests only run on the Actors listed in `ACTOR_BUILDS`, so without any we skip them altogether. A plain
 * `npm test` stays unaffected.
 */
export const describe = (name: string, fn?: SuiteFactory<object>, options: ActorTestOptions = DEFAULT_TEST_OPTIONS) => {
    vitestDescribe.runIf(actorBuilds.length > 0)(name, options, fn);
};

/**
 * Registers a vitest test for an Actor given by ID, which only runs when the Actor is listed in `ACTOR_BUILDS`:
 * against the build listed with it, or its default build without one.
 * `body` gets the test context with the soft `expect` and the full test name.
 *
 * @throws when `actorFullName` isn't a full name, so its test file fails to load: a test naming its Actor by another ID
 * would never match `ACTOR_BUILDS` and would be skipped without a word.
 */
const defineActorTest = (
    actorFullName: string,
    testName: string,
    testOptions: ActorTestOptions | undefined,
    body: (context: TestContext, name: string) => Promise<void>,
) => {
    if (!ACTOR_FULL_NAME_REGEX.test(actorFullName)) {
        throw new Error(
            `Test "${testName}" names its Actor "${actorFullName}", which is not a full name. Name the Actor ` +
                'as owner/name, e.g. "apify/web-scraper".',
        );
    }
    const options = { ...DEFAULT_TEST_OPTIONS, ...testOptions };
    const name = `${actorFullName}: ${testName}`;
    vitestTest.runIf(config.has(actorFullName))(name, options, async (context) => {
        await body({ ...context, expect: extendExpect(context.expect) }, name);
    });
};

const cleanedAfterFile = new Set<string>();

const LOCAL_LOG_TAIL_LINES = 40;

/** `run` of an Actor given by ID. */
export type StartRun<T> = ReturnType<typeof createStartRunFn<T>>;

/**
 * `run` of an ad-hoc Actor. With `runtime: 'local'` the Actor runs as it would on somebody's machine; whether that
 * happens on this machine or on the platform is decided by `APIFY_LOCAL_RUNS_ON`, so the result is only promised to
 * be what `toFinishWith` and the other matchers need. On this machine, nothing is built on the platform and `input`
 * and `options.timeout` are all that's taken from the options.
 */
export interface StartAdHocRun<T> {
    (options?: RunOptions<T> & { runtime?: 'platform' }): Promise<RunTestResult>;
    (options: RunOptions<T> & { runtime: Runtime }): Promise<RunOutcome>;
}

/**
 * `fn` gets `run`, which starts the Actor, and `apifyClient`, the client with the token the Actor's tests run with,
 * e.g. to read storages the run left elsewhere.
 *
 * @param actor - The Actor's full name, `owner/name`, e.g. `"apify/web-scraper"`, or an Actor from `defineActor`.
 * Such an ad-hoc Actor always runs: it is built from its source on the first `run`, and its builds older than
 * three days are deleted after the file's tests.
 */
export function testActor<T>(
    actor: DefinedActor,
    testName: string,
    fn: TestFunction<{ run: StartAdHocRun<T>; apifyClient: ApifyClient }>,
    testOptions?: ActorTestOptions,
): void;
export function testActor<T>(
    actor: string,
    testName: string,
    fn: TestFunction<{ run: StartRun<T>; apifyClient: ApifyClient }>,
    testOptions?: ActorTestOptions,
): void;
export function testActor<T>(
    actor: string | DefinedActor,
    testName: string,
    fn:
        | TestFunction<{ run: StartRun<T>; apifyClient: ApifyClient }>
        | TestFunction<{ run: StartAdHocRun<T>; apifyClient: ApifyClient }>,
    testOptions?: ActorTestOptions,
): void {
    if (typeof actor === 'string') {
        defineActorTest(actor, testName, testOptions, async (context) => {
            const apifyClient = getApifyClient(actor);
            const build = config.get(actor);
            const run = createStartRunFn<T>(apifyClient, context, async () => ({ actorId: actor, build }));
            await (fn as TestFunction<{ run: StartRun<T>; apifyClient: ApifyClient }>)({
                ...context,
                apifyClient,
                run,
            });
        });
        return;
    }

    if (!cleanedAfterFile.has(actor.name)) {
        cleanedAfterFile.add(actor.name);
        // Listing and deleting builds takes longer than vitest's default hook timeout.
        afterAll(async () => {
            await pruneBuilds(actor);
            await removeLocalRuns(actor);
        }, 5 * 60_000);
    }
    vitestTest(`${actor.name}: ${testName}`, { ...DEFAULT_TEST_OPTIONS, ...testOptions }, async (context) => {
        const apifyClient = clientWithToken(tokenOf(actor));
        const platformRun = (build: (actor: DefinedActor) => Promise<ActorBuild & { actorRawId: string }>) =>
            createStartRunFn<T>(
                apifyClient,
                context,
                async () => {
                    const actorBuild = await build(actor);
                    return { actorId: actorBuild.actorRawId, build: actorBuild, options: runOptionsOf(actor) };
                },
                actor.syncDelayMs,
            );
        const runOnPlatform = platformRun(buildActor);
        const runLocalOnPlatform = platformRun(buildActorForLocalRuns);
        const runLocal = async ({ input, options }: RunOptions<T>) => {
            const result = await runActorLocally(actor, { input, timeoutSecs: options?.timeout });
            // There is no run in the Console to look at, so a run that went wrong brings its log along
            if (result.status !== 'SUCCEEDED') {
                const logTail = (await result.getLog()).split('\n').slice(-LOCAL_LOG_TAIL_LINES).join('\n');
                await context.annotate(`${context.task.name} - local run ${result.status}\n${logTail}`, 'local_run');
            }
            return result;
        };
        const run = (async ({ runtime = 'platform', ...options }: RunOptions<T> & { runtime?: Runtime } = {}) => {
            if (runtime === 'platform') return runOnPlatform(options);
            const localRunsOn = process.env[LOCAL_RUNS_ON_ENV_VAR] ?? 'machine';
            if (localRunsOn !== 'machine' && localRunsOn !== 'platform') {
                throw new Error(`${LOCAL_RUNS_ON_ENV_VAR} must be "machine" or "platform", got "${localRunsOn}"`);
            }
            return localRunsOn === 'machine' ? runLocal(options) : runLocalOnPlatform(options);
        }) as StartAdHocRun<T>;
        await (fn as TestFunction<{ run: StartAdHocRun<T>; apifyClient: ApifyClient }>)({
            ...context,
            expect: extendExpect(context.expect),
            apifyClient,
            run,
        });
    });
}

/**
 * Tests an Actor's server interface directly. A build listed in `ACTOR_BUILDS` is targeted with the X-Actor-Build
 * header, otherwise the platform serves the Actor's configured server interface build.
 *
 * @param actorFullName - The Actor's full name, `owner/name`, e.g. `"apify/web-scraper"`.
 */
export const testServerInterfaceActor = (
    actorFullName: string,
    testName: string,
    fn: TestFunction<{ fetchServer: ReturnType<typeof createFetchServerFn>; apifyClient: ApifyClient }>,
    testOptions?: ActorTestOptions,
) => {
    defineActorTest(actorFullName, testName, testOptions, async (context) => {
        const apifyClient = getApifyClient(actorFullName);
        const serverInterface = await getServerInterface(
            apifyClient,
            actorFullName,
            config.get(actorFullName)?.buildNumber,
        );
        await fn({
            ...context,
            fetchServer: createFetchServerFn({ ...serverInterface, apifyClient }),
            apifyClient,
        });
    });
};

export const testTestActor = <T>(testName: string, fn: TestFunction<{ run: StartRun<T> }>) => {
    vitestTest(testName, async (context) => {
        const { expect, ...rest } = context;
        await fn({
            expect: extendExpect(expect),
            // @ts-expect-error: this just to test custom matchers
            // eslint-disable-next-line @typescript-eslint/no-empty-function
            run: () => {},
            ...rest,
        });
    });
};

/**
 * `fetch` for the Actor's server interface: `path` is resolved against its URL, e.g. `/search?q=shoes`, and `init` is
 * `fetch`'s own. By default it authenticates with the Actor's test token and selects the build under test, the one
 * `ACTOR_BUILDS` lists, with `X-Actor-Build` (none on the default build). `init` can set either header itself.
 */
const createFetchServerFn = ({ url, build, apifyClient }: ServerInterface & { apifyClient: ApifyClient }) => {
    return async (path = '/', init: RequestInit = {}): Promise<Response> => {
        const target = new URL(url.replace(/\/+$/, '') + (path.startsWith('/') ? path : `/${path}`));
        const headers = new Headers(init.headers);
        if (!headers.has('Authorization')) {
            headers.set('Authorization', `Bearer ${apifyClient.token}`);
        }
        if (build !== undefined && !headers.has('X-Actor-Build')) {
            headers.set('X-Actor-Build', build);
        }
        return fetch(target, { ...init, headers });
    };
};

interface ServerInterface {
    url: string;
    build?: string;
}

/**
 * Resolves the Actor's server interface URL, and the build from `ACTOR_BUILDS` to target with `X-Actor-Build`. Without
 * one, the tests run on the Actor's default build, so no header is sent and the platform serves its configured server
 * interface build. The platform API still calls the server interface standby (`standbyUrl`, `actorStandby`).
 * That keeps default-build runs working for testers without write access to the Actor.
 */
const getServerInterface = async (
    apifyClient: ApifyClient,
    actorFullName: string,
    buildNumber?: string,
): Promise<ServerInterface> => {
    const actorInfo = (await apifyClient.actor(actorFullName).get()) as (Actor & { standbyUrl?: string }) | undefined;
    if (!actorInfo) {
        throw new Error(`Actor "${actorFullName}" not found`);
    }
    if (!actorInfo.standbyUrl) {
        throw new Error(`Actor "${actorFullName}" doesn't have a server interface`);
    }

    return {
        url: actorInfo.standbyUrl,
        build: buildNumber,
    };
};

/**
 * `resolveActor` runs on every `run`, so an ad-hoc Actor is built by the first one and not at all by a test that
 * reuses a run with `runId`.
 */
const createStartRunFn = <T>(
    apifyClient: ApifyClient,
    testContext: TestContext,
    resolveActor: () => Promise<{ actorId: string; build?: ActorBuild; options?: ActorCallOptions }>,
    syncDelayMs = DATASET_SYNC_DELAY_MS,
) => {
    const { annotate, task } = testContext;
    return async (runOptions: RunOptions<T> = {}) => {
        const { input, options, prefilledInput, runId } = runOptions;

        if (runId) {
            const run = await apifyClient.run(runId).get();
            if (!run) {
                throw new Error(`Run with id "${runId}" doesn't exist`);
            }
            return new RunTestResult(apifyClient, run);
        }

        const { actorId, build: actorConfig, options: actorDefaults } = await resolveActor();
        const build = actorConfig?.buildNumber;
        const buildId = actorConfig?.buildId;

        // Without any input the run gets none, so it has no INPUT record either.
        const actorInput =
            input === undefined && !prefilledInput
                ? undefined
                : {
                      ...(prefilledInput && (await getActorPrefilledInput(apifyClient, actorId, buildId))),
                      ...input,
                  };

        const actor = apifyClient.actor(actorId);
        const actorInfo = await actor.get();
        const timeout = Math.min(
            actorInfo?.defaultRunOptions?.timeoutSecs ?? DEFAULT_TEST_ACTOR_TIMEOUT_SECS,
            DEFAULT_TEST_ACTOR_TIMEOUT_SECS,
        );

        const actorOptions = { timeout, build, log: null, ...actorDefaults, ...options };
        const run = await actor.call(actorInput, actorOptions);

        await shareRun(apifyClient, run);
        const runLink = generateRunLink(run);
        await annotate(`${task.name} - ${runLink}`, 'run_link');
        // @ts-expect-error: `TaskMeta` cannot be retyped
        task.meta = {
            runId: run.id,
            runLink,
            actorFullName: actorConfig?.actorFullName ?? actorId,
        };

        // waiting for dataset and statistics to sync, the Apify platform is only eventually consistent.
        await sleep(syncDelayMs);

        return new RunTestResult(apifyClient, run);
    };
};

/**
 * Lets anyone with the run's link open it, so the links in the test output and Slack work for people other than the
 * test account's owner, also when the account restricts general resource access. This exposes the run's input, log
 * and default storages to anyone with its ID. A failure only warns: the test shouldn't fail because its link won't
 * open.
 */
const shareRun = async (apifyClient: ApifyClient, run: ActorRun | ActorRunListItem) => {
    try {
        await apifyClient.run(run.id).update({ generalAccess: RUN_GENERAL_ACCESS.ANYONE_WITH_ID_CAN_READ });
    } catch (error) {
        console.warn(
            `Could not make run ${run.id} readable by anyone with its link, so it may only open for its owner: ` +
                `${(error as Error).message}`,
        );
    }
};

const generateRunLink = (run: ActorRun | ActorRunListItem): string => {
    return `https://console.apify.com/view/runs/${run.id}`;
};

/** Used for unit testing */
// eslint-disable-next-line no-underscore-dangle
export const _private = { createStartRunFn, createFetchServerFn, getServerInterface } as const;
