import type * as ApifyClientTypes from 'apify-client';
import { ActorSourceType, ApifyClient } from 'apify-client';

import { getCurrentBranch, normalizeRepoUrl, resolveRepoUrl } from './git.js';
import { logger } from './logger.js';
import type { BuildTarget } from './stdin-input.js';
import type { ActorConfig, BuildData, DryRunPlan, ExistingBuild } from './types.js';

type BuildPrActorOptions = {
    versionNumber: string;
    gitRepoUrl: string;
    actorConfig: ActorConfig;
    actorInfo: ApifyClientTypes.Actor;
};

// Fixed version number used to build from local source files, since there is no real version to track.
export const LOCAL_SOURCE_VERSION_NUMBER = '0.98';
// Stands for each Actor's default version: the one its default build tag points to
export const DEFAULT_VERSION_KEYWORD = 'default';

// Memory the platform gives every build (https://docs.apify.com/platform/actors/development/builds-and-runs/builds).
// The API has no parameter to change it, so it decides how many builds fit in an account's free memory at once.
const BUILD_MEMORY_MBYTES = 4096;
// How often a build the platform refused for lack of memory asks again, and for how long at most: the length of
// the platform's build timeout, after which waiting for other builds to free memory makes no sense
const BUILD_START_RETRY_INTERVAL_MS = 30_000;
const BUILD_START_MAX_WAIT_MS = 30 * 60_000;

// Error types the API answers with when the account has no capacity left right now, which frees up as runs and
// builds finish. The account limits the queue reads can lag behind, so a build can still hit these.
const CAPACITY_ERROR_TYPES = ['actor-memory-limit-exceeded', 'concurrent-runs-limit-exceeded'];

export const isCapacityLimitError = (err: unknown): boolean => {
    const { type, statusCode, message } = (err ?? {}) as { type?: string; statusCode?: number; message?: string };
    if (type && CAPACITY_ERROR_TYPES.includes(type)) return true;
    return statusCode === 402 && /memory|concurrent/i.test(message ?? '');
};

// Global setTimeout rather than node:timers/promises, so tests can fake the wait
const sleep = async (ms: number) =>
    new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
    });

// Shown whenever an Actor isn't set up the way CI builds need it
const ACTOR_SETUP_REQUIREMENT =
    'Before using apify-test-tools, every Actor needs at least one build under its default build tag (usually "latest"), ' +
    'built from a Git repository version whose URL points to this repository. Build it once manually on the platform.';

/**
 * Finds the Actor's default version: the one whose build the default build tag points to.
 * Usually tagged 'latest' but not necessarily (can be e.g. 'version-0').
 */
export const resolveDefaultVersion = (actorFullName: string, actorInfo: ApifyClientTypes.Actor) => {
    const defaultBuildTag = actorInfo.defaultRunOptions.build;
    logger.info(`Default build tag for ${actorFullName} is ${defaultBuildTag}`);

    // We could technically allow this but in most cases this is accidentally set wrongly and there is a workaround
    if (defaultBuildTag.match(/\d+\.\d+\.\d+/)) {
        throw new Error(
            `[${actorFullName}] Default build is a build number, not a tag. While this could work, ` +
                `we want to have a default as tag so this is often an accidental misconfiguration from the dev`,
        );
    }
    // I reported that buildNumber should probably not be optional
    const defaultBuildNumber = actorInfo.taggedBuilds?.[defaultBuildTag]?.buildNumber;
    if (!defaultBuildNumber) {
        throw new Error(`[${actorFullName}] No build found for tag "${defaultBuildTag}". ${ACTOR_SETUP_REQUIREMENT}`);
    }
    const defaultVersionNumber = defaultBuildNumber.match(/(\d+\.\d+)\.\d+/)![1];
    logger.info(`Default version for ${actorFullName} is ${defaultVersionNumber}`);

    const defaultVersion = actorInfo.versions.find((version) => version.versionNumber === defaultVersionNumber);

    return { defaultBuildNumber, defaultVersionNumber, defaultBuildTag, defaultVersion };
};

/**
 * Guards against building an Actor from a different repository than it is published from, e.g. when the
 * local `origin` remote is a fork or a mirror. Every build overwrites the version's Git URL, so building
 * from the wrong remote would silently repoint the Actor. The default version is the source of truth
 * since it is what users run. Skipped when the repo URL is passed explicitly, which is how you move an
 * Actor to a new repository on purpose.
 */
export const assertRepoUrlMatchesDefaultVersion = (
    actorFullName: string,
    defaultVersion: ApifyClientTypes.ActorVersion | undefined,
    repoUrl: string,
) => {
    if (!defaultVersion) {
        throw new Error(
            `[${actorFullName}] The version of the default build no longer exists. ${ACTOR_SETUP_REQUIREMENT}`,
        );
    }
    if (defaultVersion.sourceType !== ActorSourceType.GitRepo) {
        throw new Error(
            `[${actorFullName}] Default version ${defaultVersion.versionNumber} has source type "${defaultVersion.sourceType}", ` +
                `not "${ActorSourceType.GitRepo}". ${ACTOR_SETUP_REQUIREMENT}`,
        );
    }
    if (normalizeRepoUrl(defaultVersion.gitRepoUrl) !== normalizeRepoUrl(repoUrl)) {
        throw new Error(
            `[${actorFullName}] Repository mismatch: the git remote "origin" is ${repoUrl} but default version ` +
                `${defaultVersion.versionNumber} is built from ${defaultVersion.gitRepoUrl}. Fix the remote or the Actor's source, ` +
                `or pass --repo-url to build from a different repository on purpose.`,
        );
    }
};

const getEnvVarNames = (version: ApifyClientTypes.ActorVersion | undefined): string[] =>
    (version?.envVars ?? []).map(({ name }) => name).filter((name): name is string => !!name);

/**
 * Guards against testing an Actor with different env vars than users run it with, e.g. a variable added to
 * the default version but not to the test version, which would make the tests pass or fail for the wrong
 * reason. Only names are compared because the API doesn't return secret values.
 */
export const assertEnvVarsMatchDefaultVersion = (
    actorFullName: string,
    actorInfo: ApifyClientTypes.Actor,
    defaultVersion: ApifyClientTypes.ActorVersion | undefined,
    versionNumber: string,
) => {
    if (!defaultVersion) {
        throw new Error(
            `[${actorFullName}] The version of the default build no longer exists. ${ACTOR_SETUP_REQUIREMENT}`,
        );
    }
    const version = actorInfo.versions.find((v) => v.versionNumber === versionNumber);
    const defaultNames = getEnvVarNames(defaultVersion);
    const names = getEnvVarNames(version);
    const missing = defaultNames.filter((name) => !names.includes(name));
    const extra = names.filter((name) => !defaultNames.includes(name));
    if (missing.length === 0 && extra.length === 0) return;

    const differences = [
        missing.length > 0 ? `missing ${missing.join(', ')}` : undefined,
        extra.length > 0 ? `extra ${extra.join(', ')}` : undefined,
    ].filter(Boolean);
    throw new Error(
        `[${actorFullName}] Env vars of version ${versionNumber} are out of sync with default version ` +
            `${defaultVersion.versionNumber} (${differences.join('; ')}). ` +
            `${version ? '' : `Version ${versionNumber} doesn't exist yet, so create it on the platform first. `}` +
            `Add or remove the env vars in version ${versionNumber} so their names match the default version's.`,
    );
};

export class ApifyBuilder {
    private constructor(
        private readonly apifyClient: ApifyClient,
        private readonly actorFullName: string,
    ) {}

    getActorInfo = async (): Promise<ApifyClientTypes.Actor> => {
        const actorInfo = await this.apifyClient.actor(this.actorFullName).get();
        if (!actorInfo) {
            throw new Error(
                `[${this.actorFullName}] not found. It is not published or we are missing token to access it privately or its name is misspelled`,
            );
        }
        return actorInfo;
    };

    getDefaultVersionAndTag = async () => resolveDefaultVersion(this.actorFullName, await this.getActorInfo());

    // Mirrors `apify push`: stores the zip in the Actor's `actor-<id>-source` KV store and returns a signed
    // record URL the builder can download without a token.
    uploadSourceZip = async (versionNumber: string, zip: Buffer): Promise<string> => {
        const actorInfo = await this.apifyClient.actor(this.actorFullName).get();
        if (!actorInfo) throw new Error(`No actor named '${this.actorFullName}' was found on the platform.`);

        const store = await this.apifyClient.keyValueStores().getOrCreate(`actor-${actorInfo.id}-source`);
        const storeClient = this.apifyClient.keyValueStore(store.id);
        const key = `version-${versionNumber}.zip`;
        await storeClient.setRecord({ key, value: zip as never, contentType: 'application/zip' });

        const url = new URL(await storeClient.getRecordPublicUrl(key));
        url.searchParams.set('disableRedirect', 'true');
        return url.toString();
    };

    // Pass actorInfo when the caller already fetched it, to save an API call
    createVersionAndBuild = async (
        versionNumber: string,
        actorVersion: ApifyClientTypes.ActorVersion,
        useCache: boolean,
        actorInfo?: ApifyClientTypes.Actor,
    ): Promise<BuildData> => {
        const actorClient = this.apifyClient.actor(this.actorFullName);
        const { versions } = actorInfo ?? (await this.getActorInfo());

        // Prepare version
        const versionMissing = !versions.find((version) => version.versionNumber === versionNumber);
        if (versionMissing) {
            // create new version
            await actorClient.versions().create(actorVersion);
        } else {
            const version = actorClient.version(versionNumber);
            await version.update(actorVersion);
        }

        // We also get back actId so the testing actor can both match by actor ID and name
        // A capacity error (see isCapacityLimitError) propagates, so runAndSummarizeBuilds can queue the Actor again
        const { id, actId, buildNumber } = await actorClient.build(versionNumber, { useCache });

        logger.info(`[${this.actorFullName}]: ${id} (${buildNumber})`);
        return { buildId: id, actorRawId: actId, buildNumber, actorFullName: this.actorFullName };
    };

    /**
     * The account's memory not taken by its running Actors and builds, in MB, or undefined when the token can't read
     * the account limits. The limits can lag behind the platform, so it's an estimate.
     */
    getFreeActorMemoryMbytes = async (): Promise<number | undefined> => {
        try {
            const { limits, current } = await this.apifyClient.user('me').limits();
            return Math.max(0, (limits.maxActorMemoryGbytes - current.actorMemoryGbytes) * 1024);
        } catch (err) {
            logger.warn(`[${this.actorFullName}]: Couldn't read the account limits: ${(err as Error).message}`);
            return undefined;
        }
    };

    /**
     * Why an existing build can't run the tests, or undefined when it can: it must still exist (`delete-old-builds`
     * deletes old ones), have succeeded, and belong to this Actor. Which build to pass is the caller's choice.
     */
    whyBuildIsUnusable = async (build: Exclude<ExistingBuild, 'default'>): Promise<string | undefined> => {
        const found = await this.apifyClient.build(build.buildId).get();
        if (!found) return `build ${build.buildNumber} (${build.buildId}) no longer exists`;
        if (found.status !== 'SUCCEEDED') return `build ${build.buildNumber} has status ${found.status}`;
        if (found.actId !== build.actorRawId) return `build ${build.buildId} belongs to another Actor`;
        return undefined;
    };

    waitForBuildToFinish = async (buildId: string): Promise<ApifyClientTypes.Build> => {
        const build = await this.apifyClient.build(buildId).waitForFinish();
        const versionNumber = build.buildNumber;
        if (build.status === 'FAILED' || build.status === 'TIMED-OUT') {
            logger.error(`[${this.actorFullName}]: ${versionNumber}`);
            try {
                const log = await this.apifyClient.build(buildId).log().get();
                const logTail = log?.split('\n').slice(-40).join('\n');
                logger.error(`\n--- BUILD LOG (last 40 lines) ---\n${logTail}\n---`);
            } catch (err) {
                logger.error(`[${this.actorFullName}]: Failed to fetch build log: ${err}`);
            }
            throw new Error(
                `[BUILD][${this.actorFullName}]: Build ${buildId} (${versionNumber}) failed. ` +
                    `Not continuing with other builds and tests.`,
            );
        }
        logger.info(`[${this.actorFullName}]: ${versionNumber}`);
        return build;
    };

    static fromActorConfig = (actorConfig: ActorConfig): ApifyBuilder => {
        const { actorFullName, tokenEnvVar } = actorConfig;
        const token = process.env[tokenEnvVar];
        if (!token) {
            throw new Error(`Env var ${tokenEnvVar} is not set (needed for actor "${actorFullName}").`);
        }
        const apifyClient = new ApifyClient({ token });
        return new ApifyBuilder(apifyClient, actorFullName);
    };

    /**
     * Deletes build of all versions. Apify API doesn't allow to delete default build and we explicitly skip it
     * We delete devel builds faster because we used the for every PR until recently so just to get rid of them faster
     */
    async deleteOldBuilds({ dryRun }: { dryRun: boolean }): Promise<void> {
        // Even though we don't version our current Actors, if we ever such Actors to GitHub CI, we would accidentally delete old supported versions
        // This hardcoded solution is not ideal, but it should prevent most imaginable cases
        // All currently popular versioned Actors use `version-${number}` format
        const PROTECTED_TAGS_PREFIX = [
            'latest',
            'v-',
            'version',
            'v0',
            'v1',
            'v2',
            'v3',
            'v4',
            'v5',
            'v6',
            'v7',
            'v8',
            'v9',
        ];

        // We don't want to be too short because we might to debug something
        // but also not too long because it increases the risk of users using outdated versions
        const DEFAULT_DAYS_BACK_PROD_VERSIONS = 30;
        const DEFAULT_DAYS_BACK_DEVEL = 7;

        const actorInfo = await this.getActorInfo();

        // A build tagged 'devel' is kept for DEFAULT_DAYS_BACK_DEVEL only. Remove this once no Actor has the tag
        const taggedDevelBuildNumber: string | undefined = actorInfo.taggedBuilds!.devel?.buildNumber;

        const allTags = Object.keys(actorInfo.taggedBuilds ?? {});
        const protectedTags = allTags.filter((tag) => PROTECTED_TAGS_PREFIX.some((prefix) => tag.startsWith(prefix)));
        const protectedBuildNumbers = protectedTags.map((tag) => ({
            buildNumber: actorInfo.taggedBuilds![tag]!.buildNumber,
            tag,
        }));

        const { items } = await this.apifyClient.actor(this.actorFullName).builds().list();

        // Deleting default build throws an error, so we skip it
        const { defaultBuildNumber, defaultBuildTag } = resolveDefaultVersion(this.actorFullName, actorInfo);

        const daysAgoUnixProd = Date.now() - DEFAULT_DAYS_BACK_PROD_VERSIONS * 24 * 60 * 60 * 1000;
        const daysAgoUnixDevel = Date.now() - DEFAULT_DAYS_BACK_DEVEL * 24 * 60 * 60 * 1000;

        // Fixing API client missing buildNumber field
        type CorrectBuildColletionItem = (typeof items)[0] & { buildNumber: string };
        const buildsToDelete = (items as CorrectBuildColletionItem[]).filter((build) => {
            if (build.buildNumber === defaultBuildNumber) {
                logger.info(
                    `[DELETE OLD BUILDS][${this.actorFullName}]: Skipping default build ${defaultBuildNumber} (${defaultBuildTag}). ` +
                        `We never delete default builds`,
                );
                return false;
            }

            const protectedTagFound = protectedBuildNumbers.find(
                (protectedBuildNumber) => protectedBuildNumber.buildNumber === build.buildNumber,
            );
            if (protectedTagFound) {
                logger.info(
                    `[DELETE OLD BUILDS][${this.actorFullName}]: Skipping protected build ${protectedTagFound.buildNumber} (${protectedTagFound.tag}).`,
                );
                return false;
            }

            if (taggedDevelBuildNumber && build.buildNumber === taggedDevelBuildNumber) {
                const shouldDeleteDevelBuild = build.startedAt.getTime() < daysAgoUnixDevel;
                if (shouldDeleteDevelBuild) {
                    logger.info(
                        `[DELETE OLD BUILDS][${this.actorFullName}]: Removing olf devel build ${taggedDevelBuildNumber}.`,
                    );
                }
                return shouldDeleteDevelBuild;
            }
            return build.startedAt.getTime() < daysAgoUnixProd;
        });

        logger.info(
            `[DELETE OLD BUILDS][${this.actorFullName}]: ${dryRun ? '[DRY RUN] Would delete' : 'Deleting'} ${buildsToDelete.length} ` +
                `old builds that are non-default and older than 30 days from total ${items.length}`,
        );
        if (dryRun) {
            for (const build of buildsToDelete) {
                logger.info(`  ${build.buildNumber} (${build.id}, started ${build.startedAt.toISOString()})`);
            }
            return;
        }
        for (const build of buildsToDelete) {
            await this.apifyClient.build(build.id).delete();
        }
    }
}

type BuildOneActor = (actorConfig: ActorConfig, builder: ApifyBuilder) => Promise<BuildData>;

type QueuedActor = {
    actorConfig: ActorConfig;
    // When the platform first refused to start its build for lack of capacity
    firstRefusedAt?: number;
};

/**
 * Builds the Actors of one account, as many at once as its free memory holds (see BUILD_MEMORY_MBYTES), starting the
 * next one whenever a build finishes. The account limits can lag behind the platform, so a build the platform still
 * refuses for lack of capacity goes back to the end of the queue and the number of parallel builds shrinks to the
 * builds running at that moment. It's started again once one of them finishes, or after a while when none of this
 * account's builds is running, because other runs hold the memory. A build that starts and then fails is not re-run.
 */
const buildAccountActors = async ({
    actorConfigs,
    builders,
    buildOneActor,
    shared,
}: {
    actorConfigs: ActorConfig[];
    builders: Map<string, ApifyBuilder>;
    buildOneActor: BuildOneActor;
    // Set once any account's build fails, so no account starts more builds
    shared: { failed: boolean };
}): Promise<BuildData[]> => {
    const { tokenEnvVar } = actorConfigs[0];
    const freeMbytes = await builders.get(actorConfigs[0].actorFullName)!.getFreeActorMemoryMbytes();
    let slots =
        freeMbytes === undefined ? actorConfigs.length : Math.max(1, Math.floor(freeMbytes / BUILD_MEMORY_MBYTES));
    logger.info(
        `[${tokenEnvVar}]: ${freeMbytes === undefined ? 'unknown' : `${Math.floor(freeMbytes)} MB`} of free memory, ` +
            `building ${Math.min(slots, actorConfigs.length)} of ${actorConfigs.length} Actors at once ` +
            `(${BUILD_MEMORY_MBYTES} MB each)`,
    );

    const queue: QueuedActor[] = actorConfigs.map((actorConfig) => ({ actorConfig }));
    // Settle without rejecting, so a build that fails while the loop awaits something else isn't an unhandled rejection
    const running = new Map<string, Promise<void>>();
    let failure: unknown;
    const built: BuildData[] = [];

    const startNext = async (): Promise<'started' | 'refused'> => {
        const queued = queue.shift()!;
        const { actorFullName } = queued.actorConfig;
        const builder = builders.get(actorFullName)!;
        try {
            const buildData = await buildOneActor(queued.actorConfig, builder);
            built.push(buildData);
            running.set(
                actorFullName,
                builder.waitForBuildToFinish(buildData.buildId).then(
                    () => {
                        running.delete(actorFullName);
                    },
                    (err: unknown) => {
                        running.delete(actorFullName);
                        failure ??= err;
                        shared.failed = true;
                    },
                ),
            );
            return 'started';
        } catch (err) {
            if (!isCapacityLimitError(err)) throw err;
            const firstRefusedAt = queued.firstRefusedAt ?? Date.now();
            if (Date.now() - firstRefusedAt >= BUILD_START_MAX_WAIT_MS) {
                throw new Error(
                    `[BUILD][${actorFullName}]: The account still has no free memory to start the build after ` +
                        `${BUILD_START_MAX_WAIT_MS / 60_000} minutes of waiting: ${(err as Error).message}`,
                );
            }
            queue.push({ ...queued, firstRefusedAt });
            slots = Math.max(1, running.size);
            logger.warn(
                `[${actorFullName}]: The platform refused the build for lack of free memory ` +
                    `(${(err as Error).message}). Queued again, building ${slots} Actors at once now.`,
            );
            return 'refused';
        }
    };

    try {
        while (queue.length > 0 || running.size > 0) {
            if (failure) throw failure;
            let refused = false;
            while (!shared.failed && !refused && running.size < slots && queue.length > 0) {
                refused = (await startNext()) === 'refused';
            }
            if (failure) throw failure;
            // Another account's build failed: start nothing more, its error fails the whole step
            if (shared.failed && running.size === 0) break;
            if (running.size > 0) {
                await Promise.race(running.values());
            } else if (queue.length > 0) {
                logger.info(`[${tokenEnvVar}]: Waiting ${BUILD_START_RETRY_INTERVAL_MS / 1000} s for free memory`);
                await sleep(BUILD_START_RETRY_INTERVAL_MS);
            }
        }
    } catch (err) {
        shared.failed = true;
        throw err;
    }
    return built;
};

export const runAndSummarizeBuilds = async (
    actorConfigs: ActorConfig[],
    label: string,
    buildOneActor: BuildOneActor,
): Promise<BuildData[]> => {
    const buildersByActorFullName = new Map<string, ApifyBuilder>(
        actorConfigs.map((actorConfig) => [actorConfig.actorFullName, ApifyBuilder.fromActorConfig(actorConfig)]),
    );
    // Each token stands for one account, whose builds share its memory. fromActorConfig above checked it's set.
    const actorConfigsByToken = new Map<string, ActorConfig[]>();
    for (const actorConfig of actorConfigs) {
        const token = process.env[actorConfig.tokenEnvVar]!;
        actorConfigsByToken.set(token, [...(actorConfigsByToken.get(token) ?? []), actorConfig]);
    }

    logger.info('=========================================');
    logger.info(`STARTED ${label}:`);
    const shared = { failed: false };
    const builtByAccount = await Promise.all(
        [...actorConfigsByToken.values()].map(async (accountActorConfigs) =>
            buildAccountActors({
                actorConfigs: accountActorConfigs,
                builders: buildersByActorFullName,
                buildOneActor,
                shared,
            }),
        ),
    );
    const builds = builtByAccount.flat().sort((a, b) => a.actorFullName.localeCompare(b.actorFullName));

    logger.info('=========================================');
    logger.info(`FINISHED ${label}`);
    logger.info('SUMMARY:');
    for (const buildData of builds) {
        logger.info(`[${buildData.actorFullName}]: ${buildData.buildNumber}`);
    }
    logger.info('=========================================');

    return builds;
};

type GitBuildPlan = {
    actorFullName: string;
    versionNumber: string;
    gitRepoUrl: string;
};

type RunBuildsOptions = {
    actorConfigs: ActorConfig[];
    // A version number like "0.99", or DEFAULT_VERSION_KEYWORD for each Actor's default version
    versionNumber: string;
    repoUrl: string;
    // False when the repo URL was passed explicitly, see assertRepoUrlMatchesDefaultVersion
    shouldVerifyRepoUrl: boolean;
    branch: string;
    dryRun: boolean;
    // See assertEnvVarsMatchDefaultVersion
    requireEnvVarsInSync?: boolean;
};

export const runBuilds = async ({
    repoUrl,
    shouldVerifyRepoUrl,
    branch,
    actorConfigs,
    versionNumber,
    dryRun,
    requireEnvVarsInSync = false,
}: RunBuildsOptions): Promise<BuildData[] | DryRunPlan<GitBuildPlan>> => {
    // Fetched once per Actor and reused for the checks, the version numbers and the build itself
    const buildConfigs: BuildPrActorOptions[] = await Promise.all(
        actorConfigs.map(async (actorConfig) => {
            const actorInfo = await ApifyBuilder.fromActorConfig(actorConfig).getActorInfo();
            const { defaultVersionNumber, defaultBuildTag, defaultVersion } = resolveDefaultVersion(
                actorConfig.actorFullName,
                actorInfo,
            );
            // Builds keep the tags their version gives them, so a default version without the default build tag
            // would build fine but leave users on the previous build
            if (versionNumber === DEFAULT_VERSION_KEYWORD && defaultVersion?.buildTag !== defaultBuildTag) {
                logger.warn(
                    `[${actorConfig.actorFullName}] Default version ${defaultVersionNumber} has build tag ` +
                        `"${defaultVersion?.buildTag ?? 'none'}", not "${defaultBuildTag}", so users keep running the previous build. ` +
                        'Set the build tag of the version on the platform to change that.',
                );
            }
            if (shouldVerifyRepoUrl) {
                assertRepoUrlMatchesDefaultVersion(actorConfig.actorFullName, defaultVersion, repoUrl);
            }
            const targetVersionNumber =
                versionNumber === DEFAULT_VERSION_KEYWORD ? defaultVersionNumber : versionNumber;
            if (requireEnvVarsInSync) {
                assertEnvVarsMatchDefaultVersion(
                    actorConfig.actorFullName,
                    actorInfo,
                    defaultVersion,
                    targetVersionNumber,
                );
            }

            // Depending on if these are miniactors or standaloneActors
            let gitRepoUrl = `${repoUrl}#${branch}`;
            if (!actorConfig.folder.isRoot()) {
                gitRepoUrl = `${gitRepoUrl}:${actorConfig.folder}`;
            }
            return {
                actorConfig,
                actorInfo,
                gitRepoUrl,
                versionNumber: targetVersionNumber,
            };
        }),
    );

    // Everything above only reads, so a dry run has checked what the real run would, short of writing
    if (dryRun) {
        logger.info('[DRY RUN] Would build:');
        const builds = buildConfigs.map((buildConfig) => ({
            actorFullName: buildConfig.actorConfig.actorFullName,
            versionNumber: buildConfig.versionNumber,
            gitRepoUrl: buildConfig.gitRepoUrl,
        }));
        for (const build of builds) {
            logger.info(`  ${build.actorFullName} (${build.versionNumber}) from ${build.gitRepoUrl}`);
        }
        return { dryRun: true, builds };
    }

    const buildConfigsByActorFullName = new Map(
        buildConfigs.map((buildConfig) => [buildConfig.actorConfig.actorFullName, buildConfig]),
    );

    return runAndSummarizeBuilds(actorConfigs, 'BUILDS', async (actorConfig, builder) => {
        const buildConfig = buildConfigsByActorFullName.get(actorConfig.actorFullName)!;
        // No buildTag: the version keeps the one it has, so its build gets the tag the version already gives it
        const actorVersion: ApifyClientTypes.ActorVersion = {
            versionNumber: buildConfig.versionNumber,
            gitRepoUrl: buildConfig.gitRepoUrl,
            sourceType: ActorSourceType.GitRepo,
        };
        // Always with the Docker cache: CI always asked for it, and a clean build can still be started on the platform
        return builder.createVersionAndBuild(buildConfig.versionNumber, actorVersion, true, buildConfig.actorInfo);
    });
};

type BuildActorsOptions = Omit<RunBuildsOptions, 'repoUrl' | 'shouldVerifyRepoUrl' | 'branch'> & {
    // Defaults to the `origin` remote, see resolveRepoUrl
    repoUrl?: string;
};

/**
 * Builds exactly the given Actors from the checked-out Git branch, as it is on the remote. Fails on a detached HEAD,
 * where there is no branch to build. Used by `build` and the commands built on top of it.
 */
export const buildActors = async ({ actorConfigs, repoUrl, ...options }: BuildActorsOptions) => {
    if (actorConfigs.length === 0) {
        logger.info('No Actors to build');
        // Still the dry-run shape in a dry run, so it can't pass for a real (empty) result
        return options.dryRun ? { dryRun: true as const, builds: [] } : [];
    }
    return runBuilds({
        ...options,
        ...(await resolveRepoUrl(repoUrl)),
        actorConfigs,
        branch: await getCurrentBranch(),
    });
};

/** A build that `build` prints: a new or reused one, or `{ actorFullName }` alone for the Actor's default build. */
type BuildResult = BuildData | { actorFullName: string };

/**
 * The existing build of each Actor that has one. An Actor listed several times keeps it only when every entry names
 * the same build: entries that differ, e.g. one without a build, are a conflict, and the Actor is built from scratch.
 * get-affected-actors never lists an Actor in both functionallyChangedActors and testChangedActors, so a conflict
 * guards against a bug there (or a hand-made input) that resolves the same Actor differently in the two lists. A new
 * build is always correct, while reusing the wrong build would test old code.
 */
const resolveExistingBuilds = (targets: BuildTarget[]): Map<string, ExistingBuild> => {
    const entriesByActor = new Map<string, BuildTarget[]>();
    for (const target of targets) {
        entriesByActor.set(target.actorFullName, [...(entriesByActor.get(target.actorFullName) ?? []), target]);
    }
    const existingBuilds = new Map<string, ExistingBuild>();
    for (const [actorFullName, entries] of entriesByActor) {
        const builds = new Set(entries.map(({ build }) => JSON.stringify(build ?? null)));
        if (builds.size > 1) {
            logger.info(`[${actorFullName}]: Building, since it is listed with different builds`);
            continue;
        }
        if (entries[0].build) existingBuilds.set(actorFullName, entries[0].build);
    }
    return existingBuilds;
};

/**
 * Builds the given Actors like `buildActors`, except those listed with an existing `build` (see testChangedActors of
 * get-affected-actors). Those reuse it: `default` passes through as `{ actorFullName }`, which `test` runs on the
 * default build, and a stored build passes through while it still exists and succeeded. A stored build that can't be
 * used any more is replaced by a new build. An Actor listed with different builds, e.g. once without one, is built.
 */
export const buildOrReuseActors = async ({
    targets,
    actorConfigs,
    ...options
}: BuildActorsOptions & { targets: BuildTarget[] }): Promise<BuildResult[] | DryRunPlan<GitBuildPlan>> => {
    const existingBuilds = resolveExistingBuilds(targets);

    const reused: BuildResult[] = [];
    const toBuild: ActorConfig[] = [];
    for (const actorConfig of actorConfigs) {
        const { actorFullName } = actorConfig;
        const existing = existingBuilds.get(actorFullName);
        if (existing === undefined) {
            toBuild.push(actorConfig);
        } else if (existing === 'default') {
            logger.info(`[${actorFullName}]: Not building, the tests run on the default build`);
            reused.push({ actorFullName });
        } else {
            const reason = await ApifyBuilder.fromActorConfig(actorConfig).whyBuildIsUnusable(existing);
            if (reason) {
                logger.info(`[${actorFullName}]: Building again, since ${reason}`);
                toBuild.push(actorConfig);
            } else {
                logger.info(`[${actorFullName}]: Not building, reusing build ${existing.buildNumber}`);
                reused.push({ actorFullName, ...existing });
            }
        }
    }

    const built = await buildActors({ ...options, actorConfigs: toBuild });
    // A dry run plans only the builds; it logged the reused ones above
    if (!Array.isArray(built)) return built;
    return [...reused, ...built];
};

export const deleteOldBuilds = async (actorConfigs: ActorConfig[], { dryRun }: { dryRun: boolean }) => {
    for (const actorConfig of actorConfigs) {
        await ApifyBuilder.fromActorConfig(actorConfig).deleteOldBuilds({ dryRun });
    }
};
