import type * as ApifyClientTypes from 'apify-client';
import { ActorSourceType, ApifyApiError } from 'apify-client';

import { ApifyBuilder, assertRepoUrlMatchesDefaultVersion, isSourceHidden, resolveDefaultVersion } from './build.js';
import { isSameGitSource } from './git.js';
import { logger } from './logger.js';
import type { ActorConfig } from './types.js';

// The version the PR workflow builds and tests, which users never run
export const TEST_VERSION_NUMBER = '0.99';
// The build tag the test version gives its builds. Never the default build tag, see assertFixedSourceVersion
export const TEST_BUILD_TAG = 'pr-testing';

type EnvVar = ApifyClientTypes.ActorEnvironmentVariable;

/** What setup-test-version did, or would do in a dry run, for one Actor. */
type TestVersionSetup = {
    actorFullName: string;
    versionNumber: string;
    gitRepoUrl: string;
    buildTag: string;
    // created: the version didn't exist; updated: its source or build tag changed; unchanged: already set up
    version: 'created' | 'updated' | 'unchanged';
    // Plain env vars of the default version that were copied, with their values
    copiedEnvVars: string[];
    // Secret env vars of the default version the test version lacks. The API never returns secret values, so they
    // have to be added in Apify Console
    secretEnvVarsToAdd: string[];
    // Env vars only the test version has. Left alone, but `--require-env-vars-in-sync` fails on them
    extraEnvVars: string[];
};

type SetupTestVersionOptions = {
    actorConfigs: ActorConfig[];
    repoUrl: string;
    // False when the repo URL was passed explicitly, see assertRepoUrlMatchesDefaultVersion
    shouldVerifyRepoUrl: boolean;
    versionNumber: string;
    sourceBranch: string;
    dryRun: boolean;
};

const envVarNames = (envVars: EnvVar[] | undefined) =>
    (envVars ?? []).map(({ name }) => name).filter((name): name is string => !!name);

const explainPermissionError = (error: unknown, actorFullName: string): unknown => {
    if (!(error instanceof ApifyApiError) || (error.statusCode !== 401 && error.statusCode !== 403)) return error;
    return new Error(
        `[${actorFullName}] The token isn't allowed to change the Actor. setup-test-version needs a token that can, ` +
            `unlike the build-only tokens CI uses. (${error.message})`,
    );
};

/**
 * Points each Actor's test version at a fixed branch for good, so the PR workflow (with `build-from-fixed-branch`) only
 * starts builds and never changes the version, and its token needs no permission beyond building. Run it once per
 * repository, and again when an Actor is added or moves to another folder. Idempotent.
 *
 * Per Actor, it creates or updates the version with the branch as its Git source and TEST_BUILD_TAG as its build tag,
 * and copies the default version's plain env vars it lacks. Existing env vars are never changed or removed, and
 * secret ones can't be copied, so it lists those for a human to add.
 */
export const setupTestVersions = async ({
    actorConfigs,
    repoUrl,
    shouldVerifyRepoUrl,
    versionNumber,
    sourceBranch,
    dryRun,
}: SetupTestVersionOptions): Promise<TestVersionSetup[]> => {
    const results: TestVersionSetup[] = [];
    for (const actorConfig of actorConfigs) {
        const { actorFullName } = actorConfig;
        const builder = ApifyBuilder.fromActorConfig(actorConfig);
        const actorInfo = await builder.getActorInfo();
        const { defaultVersionNumber, defaultBuildTag, defaultVersion } = resolveDefaultVersion(
            actorFullName,
            actorInfo,
        );
        // A dry run would otherwise report wrong changes: every version looks unset and without env vars
        // TODO: remove once Apify returns both to scoped tokens, see isSourceHidden. The update is refused anyway
        if (isSourceHidden(defaultVersion)) {
            throw new Error(
                `[${actorFullName}] Apify hides the Git URL and env vars of the Actor's versions from this token. ` +
                    'setup-test-version needs a token that can change the Actor, unlike the build-only tokens CI uses.',
            );
        }
        if (shouldVerifyRepoUrl) assertRepoUrlMatchesDefaultVersion(actorFullName, defaultVersion, repoUrl);
        if (versionNumber === defaultVersionNumber) {
            throw new Error(
                `[${actorFullName}] Version ${versionNumber} is the default version, the one users run. ` +
                    `Pick another version for testing. If a build of it got the tag "${defaultBuildTag}" by mistake, ` +
                    'move the tag back to the right version in Apify Console first.',
            );
        }
        if (TEST_BUILD_TAG === defaultBuildTag) {
            throw new Error(
                `[${actorFullName}] The default build tag is "${defaultBuildTag}", the tag the test version would get. ` +
                    'Change the default build tag first.',
            );
        }

        let gitRepoUrl = `${repoUrl}#${sourceBranch}`;
        if (!actorConfig.folder.isRoot()) gitRepoUrl = `${gitRepoUrl}:${actorConfig.folder}`;

        const existing = actorInfo.versions.find((v) => v.versionNumber === versionNumber);
        const sourceIsSet =
            existing?.sourceType === ActorSourceType.GitRepo && isSameGitSource(existing.gitRepoUrl, gitRepoUrl);
        let version: TestVersionSetup['version'] = 'updated';
        if (!existing) version = 'created';
        else if (sourceIsSet && existing.buildTag === TEST_BUILD_TAG) version = 'unchanged';

        const testNames = envVarNames(existing?.envVars);
        const defaultEnvVars = defaultVersion?.envVars ?? [];
        const missing = defaultEnvVars.filter((envVar) => envVar.name && !testNames.includes(envVar.name));
        // Only what the API needs, without fields like the default version's ids
        const toCopy = missing
            .filter((envVar) => !envVar.isSecret)
            .map(({ name, value }): EnvVar => ({ name, value, isSecret: false }));
        const defaultNames = envVarNames(defaultEnvVars);
        const result: TestVersionSetup = {
            actorFullName,
            versionNumber,
            gitRepoUrl,
            buildTag: TEST_BUILD_TAG,
            version,
            copiedEnvVars: envVarNames(toCopy),
            secretEnvVarsToAdd: envVarNames(missing.filter((envVar) => envVar.isSecret)),
            extraEnvVars: testNames.filter((name) => !defaultNames.includes(name)),
        };
        results.push(result);

        const prefix = dryRun ? '[DRY RUN] Would set' : 'Setting';
        logger.info(
            `[${actorFullName}]: ${prefix} up version ${versionNumber} (${version}) to build from ${gitRepoUrl}`,
        );
        if (result.copiedEnvVars.length > 0) {
            logger.info(
                `[${actorFullName}]: Copying env vars from the default version: ${result.copiedEnvVars.join(', ')}`,
            );
        }
        if (result.secretEnvVarsToAdd.length > 0) {
            logger.warn(
                `[${actorFullName}]: Add these secret env vars to version ${versionNumber} in Apify Console, ` +
                    `the API doesn't return their values: ${result.secretEnvVarsToAdd.join(', ')}`,
            );
        }
        if (result.extraEnvVars.length > 0) {
            logger.warn(
                `[${actorFullName}]: Version ${versionNumber} has env vars the default version doesn't, ` +
                    `remove them unless that's on purpose: ${result.extraEnvVars.join(', ')}`,
            );
        }
        if (dryRun) continue;

        const actorClient = builder.getActorClient();
        const versionFields: ApifyClientTypes.ActorVersion = {
            versionNumber,
            sourceType: ActorSourceType.GitRepo,
            gitRepoUrl,
            buildTag: TEST_BUILD_TAG,
        };
        try {
            if (version === 'created') {
                await actorClient.versions().create({ ...versionFields, envVars: toCopy });
            } else {
                if (version === 'updated') await actorClient.version(versionNumber).update(versionFields);
                for (const envVar of toCopy) {
                    await actorClient.version(versionNumber).envVars().create(envVar);
                }
            }
        } catch (error) {
            throw explainPermissionError(error, actorFullName);
        }
    }
    return results;
};
