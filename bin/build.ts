import { createHash } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';

import type * as ApifyClientTypes from 'apify-client';
import { ActorSourceType, ApifyApiError, ApifyClient } from 'apify-client';

import { waitForDockerBuildToStart } from './build-progress.js';
import { getCurrentBranch, isSameGitSource, normalizeRepoUrl, resolveCommitSha, resolveRepoUrl } from './git.js';
import { logger } from './logger.js';
import type { BuildTarget } from './stdin-input.js';
import type { ActorConfig, BuildData, DryRunPlan, ExistingBuild } from './types.js';

type BuildPrActorOptions = {
    versionNumber: string;
    gitRepoUrl: string;
    actorConfig: ActorConfig;
    actorInfo: ApifyClientTypes.Actor;
    // False when the version already builds from gitRepoUrl, so building needs no permission to change the Actor
    updatesVersion: boolean;
    // True when the version is built as it is without knowing its source, which Apify hides from the token
    trustsHiddenSource: boolean;
};

// `build-from-local` zips are only read while their build starts; a week covers looking back at a recent one
const OLD_SOURCE_ZIP_DAYS = 7;
// How many times a build from local source is restarted when a concurrent one changes the version under it
const MAX_LOCAL_BUILD_ATTEMPTS = 8;
// Fixed version number used to build from local source files, since there is no real version to track.
export const LOCAL_SOURCE_VERSION_NUMBER = '0.98';
// Stands for each Actor's default version: the one its default build tag points to
export const DEFAULT_VERSION_KEYWORD = 'default';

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
 * Whether Apify hides the version's source from the token. A token with limited permissions gets a Git version without
 * its Git URL and env vars, even with the Read permission on the Actor, and nothing in the response says so.
 *
 * TODO: remove this and everything that depends on it once Apify returns both fields to scoped tokens with Read. The
 * regular checks then work for those tokens too. Keep `--source-commit`: it also catches a branch that moved.
 */
export const isSourceHidden = (version: ApifyClientTypes.ActorVersion | undefined): boolean =>
    version?.sourceType === ActorSourceType.GitRepo &&
    !(version as Partial<ApifyClientTypes.ActorVersionGitRepo>).gitRepoUrl;

/**
 * Guards against building an Actor from a different repository than it is published from, e.g. when the
 * local `origin` remote is a fork or a mirror. Every build overwrites the version's Git URL, so building
 * from the wrong remote would silently repoint the Actor. The default version is the source of truth
 * since it is what users run. Skipped when the repo URL is passed explicitly, which is how you move an
 * Actor to a new repository on purpose, and with a warning when Apify hides the Git URL: a token that can't
 * see it can't change it either.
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
    // TODO: always compare the Git URL once Apify returns it to scoped tokens, see isSourceHidden
    if (isSourceHidden(defaultVersion)) {
        logger.warn(
            `[${actorFullName}] Apify hides the Git URLs of the Actor's versions from this token, so the repository ` +
                'could not be checked.',
        );
        return;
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
 * reason. Only names are compared because the API doesn't return secret values. When Apify hides the names too, it only
 * warns: failing would make every repository with a limited token turn the check off.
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
    if (versionNumber === defaultVersion.versionNumber) return;
    const version = actorInfo.versions.find((v) => v.versionNumber === versionNumber);
    // TODO: always compare the names once Apify returns the env vars to scoped tokens, see isSourceHidden
    if (isSourceHidden(defaultVersion) || isSourceHidden(version)) {
        logger.warn(
            `[${actorFullName}] Apify hides the env vars of the Actor's versions from this token, so they could NOT be ` +
                `checked. Make sure that version ${versionNumber} has the same ones as default version ` +
                `${defaultVersion.versionNumber}, or the tests may pass or fail for the wrong reason.`,
        );
        return;
    }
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

/**
 * Guards a build from a fixed branch (`build --source-branch`), which CI runs with a token that may only build. The
 * version must already exist, set up by setup-test-version with its env vars and build tag, since creating it here
 * would need a token that can change the Actor and would leave both out. A version asked for by number must not carry the default build tag, or
 * every build of it would replace what users run. That holds also when it is the default version: a single build of a
 * test version with that tag makes it the default one.
 */
const assertFixedSourceVersion = (
    actorFullName: string,
    version: ApifyClientTypes.ActorVersion | undefined,
    versionNumber: string,
    { isDefaultRequested, defaultBuildTag }: { isDefaultRequested: boolean; defaultBuildTag: string },
) => {
    if (!version) {
        throw new Error(
            `[${actorFullName}] Version ${versionNumber} doesn't exist. Create it once with ` +
                `\`apify-test-tools setup-test-version\`, using a token that can change the Actor.`,
        );
    }
    if (!isDefaultRequested && version.buildTag === defaultBuildTag) {
        throw new Error(
            `[${actorFullName}] Version ${versionNumber} has the default build tag "${defaultBuildTag}", so its ` +
                `builds would go to users. Run \`apify-test-tools setup-test-version\` to give it its own tag.`,
        );
    }
};

/** Why a version update was refused, in words that say what to do, or the original error for any other failure. */
const explainVersionUpdateError = (
    error: unknown,
    actorFullName: string,
    versionNumber: string,
    gitRepoUrl: string,
): unknown => {
    if (!(error instanceof ApifyApiError) || (error.statusCode !== 401 && error.statusCode !== 403)) return error;
    return new Error(
        `[${actorFullName}] Can't point version ${versionNumber} at ${gitRepoUrl}: the token isn't allowed to ` +
            `change the Actor, e.g. because it may only build. Point the version there once with a token that can, ` +
            `with \`apify-test-tools setup-test-version\` for the test version or in Apify Console. (${error.message})`,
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

    getActorClient = () => this.apifyClient.actor(this.actorFullName);

    getDefaultVersionAndTag = async () => resolveDefaultVersion(this.actorFullName, await this.getActorInfo());

    private getSourceStore = async (actorInfo?: ApifyClientTypes.Actor) => {
        const { id } = actorInfo ?? (await this.getActorInfo());
        const store = await this.apifyClient.keyValueStores().getOrCreate(`actor-${id}-source`);
        return this.apifyClient.keyValueStore(store.id);
    };

    // Mirrors `apify push`: stores the zip in the Actor's `actor-<id>-source` KV store and returns a signed
    // record URL the builder can download without a token. The key carries the day and a hash of the zip, so
    // concurrent uploads of different sources never overwrite each other and old ones can be told by name.
    uploadSourceZip = async (
        versionNumber: string,
        zip: Buffer,
        actorInfo?: ApifyClientTypes.Actor,
    ): Promise<{ key: string; url: string }> => {
        const storeClient = await this.getSourceStore(actorInfo);
        const day = new Date().toISOString().slice(0, 10);
        const hash = createHash('sha256').update(zip).digest('hex').slice(0, 16);
        const key = `version-${versionNumber}-${day}-${hash}.zip`;
        await storeClient.setRecord({ key, value: zip as never, contentType: 'application/zip' });

        const url = new URL(await storeClient.getRecordPublicUrl(key));
        url.searchParams.set('disableRedirect', 'true');
        return { key, url: url.toString() };
    };

    /** Deletes the source zips `uploadSourceZip` stored more than `daysBack` days ago. */
    deleteOldSourceZips = async ({ dryRun, daysBack }: { dryRun: boolean; daysBack: number }): Promise<void> => {
        // Looked up by name rather than through `getSourceStore`, which would create it: a dry run changes nothing,
        // and an Actor that was never built from local source has no store to clean.
        const { id, username } = await this.getActorInfo();
        const storeClient = this.apifyClient.keyValueStore(`${username}~actor-${id}-source`);
        if (!(await storeClient.get())) return;
        const cutoffDay = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const { items } = await storeClient.listKeys({ limit: 1000 });
        const oldKeys = items
            .map(({ key }) => key)
            .filter((key) => {
                // Before uploads were named after their day and content, they all went to this one record. Nothing
                // writes it anymore, and it carries no date, so it counts as old.
                if (/^version-[\d.]+\.zip$/.test(key)) return true;
                const day = /^version-[\d.]+-(\d{4}-\d{2}-\d{2})-[0-9a-f]+\.zip$/.exec(key)?.[1];
                return day !== undefined && day < cutoffDay;
            });
        logger.info(
            `[DELETE OLD BUILDS][${this.actorFullName}]: ${dryRun ? '[DRY RUN] Would delete' : 'Deleting'} ${oldKeys.length} ` +
                `source zips older than ${daysBack} days`,
        );
        if (dryRun) return;
        for (const key of oldKeys) await storeClient.deleteRecord(key);
    };

    // Pass actorInfo when the caller already fetched it, to save an API call. With updateVersion false the version
    // is built as it is, which needs only the permission to build.
    createVersionAndBuild = async (
        versionNumber: string,
        actorVersion: ApifyClientTypes.ActorVersion,
        useCache: boolean,
        actorInfo?: ApifyClientTypes.Actor,
        updateVersion = true,
    ): Promise<BuildData> => {
        const actorClient = this.apifyClient.actor(this.actorFullName);

        if (updateVersion) {
            const { versions } = actorInfo ?? (await this.getActorInfo());
            const versionMissing = !versions.find((version) => version.versionNumber === versionNumber);
            try {
                if (versionMissing) {
                    await actorClient.versions().create(actorVersion);
                } else {
                    await actorClient.version(versionNumber).update(actorVersion);
                }
            } catch (error) {
                const gitRepoUrl = 'gitRepoUrl' in actorVersion ? actorVersion.gitRepoUrl : 'its new source';
                throw explainVersionUpdateError(error, this.actorFullName, versionNumber, gitRepoUrl);
            }
        } else {
            logger.info(`[${this.actorFullName}]: Building version ${versionNumber} as it is`);
        }

        // We also get back actId so the testing actor can both match by actor ID and name
        const { id, actId, buildNumber } = await actorClient.build(versionNumber, { useCache });

        logger.info(`[${this.actorFullName}]: ${id} (${buildNumber})`);
        return { buildId: id, actorRawId: actId, buildNumber, actorFullName: this.actorFullName };
    };

    /**
     * Builds the zipped source as the local-source version, the way `apify push` does, and waits for the build:
     * inline SOURCE_FILES are capped at ~9 MB, so the zip goes through the Actor's source key-value store. `version`
     * adds fields to that version.
     *
     * A build takes whatever the version points at when it starts, and the version is shared by everyone building
     * this Actor from local source. So the build's own record of its source is checked afterwards, and the version
     * is pointed back and built again if somebody else's update got in between.
     *
     * The zip is deleted once the build is over, whichever way it ended. Its signed URL stays on the version and the
     * build, where the owner's token can read it, and nothing needs the source after the build.
     */
    buildFromLocalSource = async (
        zip: Buffer,
        {
            actorInfo,
            version,
        }: { actorInfo?: ApifyClientTypes.Actor; version?: Partial<ApifyClientTypes.ActorVersion> } = {},
    ): Promise<BuildData> => {
        const { key, url } = await this.uploadSourceZip(LOCAL_SOURCE_VERSION_NUMBER, zip, actorInfo);
        const actorVersion = {
            ...version,
            versionNumber: LOCAL_SOURCE_VERSION_NUMBER,
            tarballUrl: url,
            sourceType: ActorSourceType.Tarball,
        } as ApifyClientTypes.ActorVersion;

        try {
            for (let attempt = 1; ; attempt++) {
                // Only the first attempt can trust the caller's `actorInfo`: after it the version surely exists.
                const buildData = await this.createVersionAndBuild(
                    LOCAL_SOURCE_VERSION_NUMBER,
                    actorVersion,
                    false,
                    attempt === 1 ? actorInfo : undefined,
                );
                const build = (await this.apifyClient.build(buildData.buildId).get()) as
                    | { actVersion?: { tarballUrl?: string } }
                    | undefined;
                if (build?.actVersion?.tarballUrl?.includes(`/records/${key}`)) {
                    await this.waitForBuildToFinish(buildData.buildId);
                    return buildData;
                }

                logger.warn(
                    `[${this.actorFullName}]: build ${buildData.buildNumber} took another source, building again`,
                );
                await this.apifyClient
                    .build(buildData.buildId)
                    .abort()
                    .catch(() => undefined);
                if (attempt === MAX_LOCAL_BUILD_ATTEMPTS) {
                    throw new Error(
                        `[${this.actorFullName}] Version ${LOCAL_SOURCE_VERSION_NUMBER} kept being changed by other ` +
                            `builds from local source, gave up after ${MAX_LOCAL_BUILD_ATTEMPTS} attempts.`,
                    );
                }
                // Builders that collided would collide again if they all came straight back, so they spread out.
                await setTimeout(Math.random() * 2000 * attempt);
            }
        } finally {
            const storeClient = await this.getSourceStore(actorInfo);
            await storeClient.deleteRecord(key).catch((error: unknown) => {
                logger.warn(`[${this.actorFullName}]: could not delete the source zip ${key}: ${error}`);
            });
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

    buildClient = (buildId: string) => this.apifyClient.build(buildId);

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

    /** For Actors that aren't in the config: `actorFullName` is looked up with `token`. */
    static fromToken = (token: string, actorFullName: string): ApifyBuilder =>
        new ApifyBuilder(new ApifyClient({ token }), actorFullName);

    static fromActorConfig = (actorConfig: ActorConfig): ApifyBuilder => {
        const { actorFullName, buildTokenEnvVar } = actorConfig;
        const token = process.env[buildTokenEnvVar];
        if (!token) {
            throw new Error(`Env var ${buildTokenEnvVar} is not set (needed for actor "${actorFullName}").`);
        }
        const apifyClient = new ApifyClient({ token });
        return new ApifyBuilder(apifyClient, actorFullName);
    };

    /**
     * Deletes build of all versions. Apify API doesn't allow to delete default build and we explicitly skip it
     */
    async deleteOldBuilds({ dryRun, daysBack }: { dryRun: boolean; daysBack?: number }): Promise<void> {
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

        const actorInfo = await this.getActorInfo();

        const allTags = Object.keys(actorInfo.taggedBuilds ?? {});
        const protectedTags = allTags.filter((tag) => PROTECTED_TAGS_PREFIX.some((prefix) => tag.startsWith(prefix)));
        const protectedBuildNumbers = protectedTags.map((tag) => ({
            buildNumber: actorInfo.taggedBuilds![tag]!.buildNumber,
            tag,
        }));

        const { items } = await this.apifyClient.actor(this.actorFullName).builds().list();

        // Deleting default build throws an error, so we skip it
        const { defaultBuildNumber, defaultBuildTag } = resolveDefaultVersion(this.actorFullName, actorInfo);

        const daysBackProd = daysBack ?? DEFAULT_DAYS_BACK_PROD_VERSIONS;
        const daysAgoUnixProd = Date.now() - daysBackProd * 24 * 60 * 60 * 1000;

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

            return build.startedAt.getTime() < daysAgoUnixProd;
        });

        logger.info(
            `[DELETE OLD BUILDS][${this.actorFullName}]: ${dryRun ? '[DRY RUN] Would delete' : 'Deleting'} ${buildsToDelete.length} ` +
                `old builds that are non-default and older than ${daysBackProd} days from total ${items.length}`,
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

/** How far `build` waits for the builds it starts, see the `--wait-until` flag. */
export const WAIT_UNTIL_CHOICES = ['finished', 'docker-build'] as const;
type WaitUntil = (typeof WAIT_UNTIL_CHOICES)[number];

type WaitOptions = {
    // 'docker-build' returns once each build has started its Docker build, past cloning the source and the
    // platform's actor.json and schema checks, with the builds marked `finished: false`. `test` waits for those
    // before running the tests.
    waitUntil?: WaitUntil;
    // With 'docker-build', the commit each build must clone, see waitForDockerBuildToStart
    sourceCommit?: string;
    // With 'finished', checks a build that succeeded, and fails the command by throwing
    onBuilt?: (buildData: BuildData, build: ApifyClientTypes.Build) => void;
};

/**
 * Like Promise.all, but fails only once every promise has settled, and logs every failure rather than just the first.
 * A build that is still waiting to clone its source must not outlive this command: once the command ends, the PR
 * workflow lets the next PR replace the code on the shared source branch.
 */
const settleAll = async <T>(promises: Promise<T>[]): Promise<T[]> => {
    const results = await Promise.allSettled(promises);
    const reasons = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
    if (reasons.length === 0) return Promise.all(promises);
    for (const reason of reasons.slice(1)) logger.error(`[ERROR]: ${(reason as Error).message}`);
    throw reasons[0];
};

export const waitAndSummarizeBuilds = async (
    startedBuilds: BuildData[],
    buildersMap: Map<string, ApifyBuilder>,
    label: string,
    { waitUntil = 'finished', sourceCommit, onBuilt }: WaitOptions = {},
): Promise<BuildData[]> => {
    logger.info('=========================================');
    logger.info(`${waitUntil === 'docker-build' ? 'STARTED DOCKER BUILD OF' : 'FINISHED'} ${label}:`);
    await settleAll(
        startedBuilds.map(async (buildData) => {
            const builder = buildersMap.get(buildData.actorFullName)!;
            if (waitUntil === 'docker-build') {
                await waitForDockerBuildToStart(builder.buildClient(buildData.buildId), buildData, { sourceCommit });
                return;
            }
            const build = await builder.waitForBuildToFinish(buildData.buildId);
            onBuilt?.(buildData, build);
        }),
    );

    logger.info('=========================================');
    logger.info('SUMMARY:');
    for (const buildData of startedBuilds.sort((a, b) => a.actorFullName.localeCompare(b.actorFullName))) {
        logger.info(`[${buildData.actorFullName}]: ${buildData.buildNumber}`);
    }
    logger.info('=========================================');

    if (waitUntil === 'docker-build') {
        logger.info('The builds go on: `test` waits for them to finish');
        return startedBuilds.map((buildData) => ({ ...buildData, finished: false as const }));
    }
    return startedBuilds;
};

export const runAndSummarizeBuilds = async (
    actorConfigs: ActorConfig[],
    label: string,
    buildOneActor: (actorConfig: ActorConfig, builder: ApifyBuilder) => Promise<BuildData>,
    waitOptions: WaitOptions = {},
): Promise<BuildData[]> => {
    const buildersByActorFullName = new Map<string, ApifyBuilder>(
        actorConfigs.map((actorConfig) => [actorConfig.actorFullName, ApifyBuilder.fromActorConfig(actorConfig)]),
    );
    logger.info('=========================================');
    logger.info(`STARTED ${label}:`);
    const startedBuilds: BuildData[] = [];
    try {
        await settleAll(
            actorConfigs.map(async (actorConfig) => {
                const builder = buildersByActorFullName.get(actorConfig.actorFullName)!;
                startedBuilds.push(await buildOneActor(actorConfig, builder));
            }),
        );
    } catch (error) {
        // The builds that did start still have to be waited for, see settleAll
        await waitAndSummarizeBuilds(startedBuilds, buildersByActorFullName, label, waitOptions).catch(
            (waitError: Error) => logger.error(`[ERROR]: ${waitError.message}`),
        );
        throw error;
    }

    return waitAndSummarizeBuilds(startedBuilds, buildersByActorFullName, label, waitOptions);
};

/**
 * Why a build may have the wrong code, or undefined when it cloned `expectedCommit`. Unlike the version's Git URL, the
 * commit is visible to every token that can read the build.
 */
const describeWrongCommit = (
    { actorFullName, buildNumber }: BuildData,
    build: ApifyClientTypes.Build,
    expectedCommit: string,
    branch: string,
): { message: string; isKnown: boolean } | undefined => {
    // Missing in the client's types
    const { gitCommitId } = build as ApifyClientTypes.Build & { gitCommitId?: string };
    if (gitCommitId === expectedCommit) return undefined;
    if (!gitCommitId) {
        return {
            message: `[${actorFullName}] Apify didn't return the commit of build ${buildNumber}, so it could not be checked.`,
            isKnown: false,
        };
    }
    return {
        message:
            `[${actorFullName}] Build ${buildNumber} was built from commit ${gitCommitId}, not from ${expectedCommit}. ` +
            `Either its version doesn't build from the branch ${branch} of this repository, which you can check in ` +
            'Apify Console, or something else moved the branch before the build cloned it.',
        isKnown: true,
    };
};

type GitBuildPlan = {
    actorFullName: string;
    versionNumber: string;
    gitRepoUrl: string;
    // Whether the build first points the version at gitRepoUrl, which needs a token that can change the Actor
    updatesVersion: boolean;
    // Set when the version is built as it is and Apify hides its source, so gitRepoUrl is only where it should point
    isSourceHidden?: true;
};

type RunBuildsOptions = {
    actorConfigs: ActorConfig[];
    // A version number like "0.99", or DEFAULT_VERSION_KEYWORD for each Actor's default version
    versionNumber: string;
    repoUrl: string;
    // False when the repo URL was passed explicitly, see assertRepoUrlMatchesDefaultVersion
    shouldVerifyRepoUrl: boolean;
    branch: string;
    // True when branch is a fixed source branch (--source-branch) rather than the checked-out one, see
    // assertFixedSourceVersion
    isFixedSourceBranch?: boolean;
    // The commit every build must clone. Unset, only a default version with a hidden source is compared, with HEAD
    sourceCommit?: string;
    dryRun: boolean;
    // See assertEnvVarsMatchDefaultVersion
    requireEnvVarsInSync?: boolean;
    waitUntil?: WaitUntil;
};

export const runBuilds = async ({
    repoUrl,
    shouldVerifyRepoUrl,
    branch,
    isFixedSourceBranch = false,
    sourceCommit,
    actorConfigs,
    versionNumber,
    dryRun,
    requireEnvVarsInSync = false,
    waitUntil,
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
            const currentVersion = actorInfo.versions.find((v) => v.versionNumber === targetVersionNumber);
            const isDefaultRequested = versionNumber === DEFAULT_VERSION_KEYWORD;
            if (isFixedSourceBranch) {
                assertFixedSourceVersion(actorConfig.actorFullName, currentVersion, targetVersionNumber, {
                    isDefaultRequested,
                    defaultBuildTag,
                });
            } else if (!isDefaultRequested && currentVersion?.buildTag === defaultBuildTag) {
                // Only a warning: builds without a fixed source branch never checked this, so failing would break
                // repositories that are set up this way
                logger.warn(
                    `[${actorConfig.actorFullName}] Version ${targetVersionNumber} has the default build tag ` +
                        `"${defaultBuildTag}", so this build goes to users. If it's a test version, give it its own ` +
                        'build tag in Apify Console.',
                );
            }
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
            // Rewriting a version with the source it already has changes nothing, and skipping it is what lets a token
            // that may only build build a version that points at the right branch, e.g. the default one at master
            const hasSource =
                currentVersion?.sourceType === ActorSourceType.GitRepo &&
                isSameGitSource(currentVersion.gitRepoUrl, gitRepoUrl);
            // A token that can't see the source can't change it either, so a version expected to stay on one branch is
            // built as it is, and the commit it was built from is checked instead. Any other build has to point the
            // version somewhere new, which fails with a message that says so
            // TODO: rely on hasSource alone once Apify returns the Git URL to scoped tokens, see isSourceHidden
            const trustsHiddenSource =
                isSourceHidden(currentVersion) && shouldVerifyRepoUrl && (isFixedSourceBranch || isDefaultRequested);
            return {
                actorConfig,
                actorInfo,
                gitRepoUrl,
                versionNumber: targetVersionNumber,
                updatesVersion: !hasSource && !trustsHiddenSource,
                trustsHiddenSource,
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
            updatesVersion: buildConfig.updatesVersion,
            ...(buildConfig.trustsHiddenSource ? { isSourceHidden: true as const } : {}),
        }));
        for (const build of builds) {
            const update = build.updatesVersion ? ', pointing the version there first' : '';
            const hidden = build.isSourceHidden ? ' if it points there, which this token cannot see' : '';
            logger.info(`  ${build.actorFullName} (${build.versionNumber}) from ${build.gitRepoUrl}${update}${hidden}`);
        }
        return { dryRun: true, builds };
    }

    const buildConfigsByActorFullName = new Map(
        buildConfigs.map((buildConfig) => [buildConfig.actorConfig.actorFullName, buildConfig]),
    );

    // Nothing names the commit of a default version's build, so that one is compared with the checked-out commit. It only
    // warns, since a push that came later may have moved the branch
    const headCommit =
        !isFixedSourceBranch && buildConfigs.some(({ trustsHiddenSource }) => trustsHiddenSource)
            ? await resolveCommitSha('HEAD')
            : undefined;
    const onBuilt = (buildData: BuildData, build: ApifyClientTypes.Build) => {
        const { trustsHiddenSource } = buildConfigsByActorFullName.get(buildData.actorFullName)!;
        const expectedCommit = sourceCommit ?? (trustsHiddenSource ? headCommit : undefined);
        if (!expectedCommit) return;
        const wrongCommit = describeWrongCommit(buildData, build, expectedCommit, branch);
        if (!wrongCommit) {
            logger.info(`[${buildData.actorFullName}]: ${buildData.buildNumber} was built from ${expectedCommit}`);
            return;
        }
        if (sourceCommit && wrongCommit.isKnown) throw new Error(wrongCommit.message);
        logger.warn(wrongCommit.message);
    };

    const startBuild = async (actorConfig: ActorConfig, builder: ApifyBuilder) => {
        const buildConfig = buildConfigsByActorFullName.get(actorConfig.actorFullName)!;
        // No buildTag: the version keeps the one it has, so its build gets the tag the version already gives it
        const actorVersion: ApifyClientTypes.ActorVersion = {
            versionNumber: buildConfig.versionNumber,
            gitRepoUrl: buildConfig.gitRepoUrl,
            sourceType: ActorSourceType.GitRepo,
        };
        // Always with the Docker cache: CI always asked for it, and a clean build can still be started on the platform
        return builder.createVersionAndBuild(
            buildConfig.versionNumber,
            actorVersion,
            true,
            buildConfig.actorInfo,
            buildConfig.updatesVersion,
        );
    };

    return runAndSummarizeBuilds(actorConfigs, 'BUILDS', startBuild, { waitUntil, sourceCommit, onBuilt });
};

type BuildActorsOptions = Omit<
    RunBuildsOptions,
    'repoUrl' | 'shouldVerifyRepoUrl' | 'branch' | 'isFixedSourceBranch'
> & {
    // Defaults to the `origin` remote, see resolveRepoUrl
    repoUrl?: string;
    // Build from this branch instead of the checked-out one, see assertFixedSourceVersion
    sourceBranch?: string;
};

/**
 * Builds exactly the given Actors from the checked-out Git branch, as it is on the remote, or from sourceBranch when
 * given. Without sourceBranch, fails on a detached HEAD, where there is no branch to build. Used by `build` and the
 * commands built on top of it.
 */
export const buildActors = async ({ actorConfigs, repoUrl, sourceBranch, ...options }: BuildActorsOptions) => {
    if (actorConfigs.length === 0) {
        logger.info('No Actors to build');
        // Still the dry-run shape in a dry run, so it can't pass for a real (empty) result
        return options.dryRun ? { dryRun: true as const, builds: [] } : [];
    }
    return runBuilds({
        ...options,
        ...(await resolveRepoUrl(repoUrl)),
        actorConfigs,
        branch: sourceBranch ?? (await getCurrentBranch()),
        isFixedSourceBranch: sourceBranch !== undefined,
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
        const builder = ApifyBuilder.fromActorConfig(actorConfig);
        await builder.deleteOldBuilds({ dryRun });
        await builder.deleteOldSourceZips({ dryRun, daysBack: OLD_SOURCE_ZIP_DAYS });
    }
};
