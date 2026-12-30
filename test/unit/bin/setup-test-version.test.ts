import type * as ApifyClientTypes from 'apify-client';
import { ActorSourceType, ApifyApiError, ApifyClient } from 'apify-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setupTestVersions } from '../../../bin/setup-test-version.js';
import type { ActorConfig } from '../../../bin/types.js';

vi.mock('apify-client', async (importOriginal) => {
    const actual = await importOriginal<typeof ApifyClientTypes>();
    return { ...actual, ApifyClient: vi.fn() };
});

const ACTOR = 'owner/actor';
const REPO_URL = 'git@github.com:owner/repo';
const TOKEN_ENV_VAR = 'APIFY_TOKEN_SETUP';
const PR_TESTING_URL = `${REPO_URL}#apify-test-tools/pr-testing:actors/a`;

const actorConfig = {
    actorFullName: ACTOR,
    buildTokenEnvVar: TOKEN_ENV_VAR,
    folder: { isRoot: () => false, toString: () => 'actors/a' },
} as unknown as ActorConfig;

const defaultVersion: ApifyClientTypes.ActorVersion = {
    versionNumber: '0.1',
    sourceType: ActorSourceType.GitRepo,
    gitRepoUrl: `${REPO_URL}#master:actors/a`,
    buildTag: 'latest',
    envVars: [
        { name: 'PLAIN', value: 'plain-value', isSecret: false },
        { name: 'SECRET', value: 'encrypted', isSecret: true },
    ],
};

const makeActorInfo = (testVersion?: Partial<ApifyClientTypes.ActorVersion>): ApifyClientTypes.Actor =>
    ({
        defaultRunOptions: { build: 'latest' },
        taggedBuilds: { latest: { buildNumber: '0.1.5' } },
        versions: [
            defaultVersion,
            ...(testVersion ? [{ versionNumber: '0.99', sourceType: ActorSourceType.GitRepo, ...testVersion }] : []),
        ],
    }) as unknown as ApifyClientTypes.Actor;

describe('setupTestVersions', () => {
    const createVersion = vi.fn();
    const updateVersion = vi.fn();
    const createEnvVar = vi.fn();
    let actorInfo: ApifyClientTypes.Actor;

    beforeEach(() => {
        vi.stubEnv(TOKEN_ENV_VAR, 'token');
        vi.mocked(ApifyClient).mockImplementation(function () {
            return {
                actor: () => ({
                    get: async () => actorInfo,
                    versions: () => ({ create: createVersion }),
                    version: () => ({ update: updateVersion, envVars: () => ({ create: createEnvVar }) }),
                }),
            };
        } as never);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.clearAllMocks();
    });

    const setup = async (dryRun = false, versionNumber = '0.99') =>
        setupTestVersions({
            actorConfigs: [actorConfig],
            repoUrl: REPO_URL,
            shouldVerifyRepoUrl: true,
            versionNumber,
            sourceBranch: 'apify-test-tools/pr-testing',
            dryRun,
        });

    it('creates the version with the plain env vars and lists the secret ones to add', async () => {
        actorInfo = makeActorInfo();
        await expect(setup()).resolves.toStrictEqual([
            {
                actorFullName: ACTOR,
                versionNumber: '0.99',
                gitRepoUrl: PR_TESTING_URL,
                buildTag: 'pr-testing',
                version: 'created',
                copiedEnvVars: ['PLAIN'],
                secretEnvVarsToAdd: ['SECRET'],
                extraEnvVars: [],
            },
        ]);
        expect(createVersion).toHaveBeenCalledExactlyOnceWith({
            versionNumber: '0.99',
            sourceType: ActorSourceType.GitRepo,
            gitRepoUrl: PR_TESTING_URL,
            buildTag: 'pr-testing',
            envVars: [{ name: 'PLAIN', value: 'plain-value', isSecret: false }],
        });
    });

    it('repoints a version that builds from a PR branch, keeping its env vars and adding the missing ones', async () => {
        actorInfo = makeActorInfo({
            gitRepoUrl: `${REPO_URL}#some-pr:actors/a`,
            envVars: [
                { name: 'SECRET', isSecret: true },
                { name: 'LEFTOVER', value: 'x' },
            ],
        });
        await expect(setup()).resolves.toMatchObject([
            { version: 'updated', copiedEnvVars: ['PLAIN'], secretEnvVarsToAdd: [], extraEnvVars: ['LEFTOVER'] },
        ]);
        expect(updateVersion).toHaveBeenCalledExactlyOnceWith({
            versionNumber: '0.99',
            sourceType: ActorSourceType.GitRepo,
            gitRepoUrl: PR_TESTING_URL,
            buildTag: 'pr-testing',
        });
        expect(createEnvVar).toHaveBeenCalledExactlyOnceWith({ name: 'PLAIN', value: 'plain-value', isSecret: false });
        expect(createVersion).not.toHaveBeenCalled();
    });

    it('changes nothing when the version is already set up', async () => {
        actorInfo = makeActorInfo({
            gitRepoUrl: PR_TESTING_URL,
            buildTag: 'pr-testing',
            envVars: defaultVersion.envVars,
        });
        await expect(setup()).resolves.toMatchObject([{ version: 'unchanged', copiedEnvVars: [] }]);
        expect(updateVersion).not.toHaveBeenCalled();
        expect(createEnvVar).not.toHaveBeenCalled();
    });

    it('gives a version with the default build tag its own tag', async () => {
        actorInfo = makeActorInfo({ gitRepoUrl: PR_TESTING_URL, buildTag: 'latest', envVars: defaultVersion.envVars });
        await expect(setup()).resolves.toMatchObject([{ version: 'updated' }]);
        expect(updateVersion).toHaveBeenCalledWith(expect.objectContaining({ buildTag: 'pr-testing' }));
    });

    it('changes nothing in a dry run', async () => {
        actorInfo = makeActorInfo();
        await expect(setup(true)).resolves.toMatchObject([{ version: 'created' }]);
        expect(createVersion).not.toHaveBeenCalled();
        expect(updateVersion).not.toHaveBeenCalled();
    });

    it('refuses to set up the default version', async () => {
        actorInfo = makeActorInfo();
        await expect(setup(false, '0.1')).rejects.toThrow('Version 0.1 is the default version');
    });

    it('checks the repository against the default version', async () => {
        actorInfo = makeActorInfo();
        await expect(
            setupTestVersions({
                actorConfigs: [actorConfig],
                repoUrl: 'git@github.com:fork/repo',
                shouldVerifyRepoUrl: true,
                versionNumber: '0.99',
                sourceBranch: 'apify-test-tools/pr-testing',
                dryRun: false,
            }),
        ).rejects.toThrow('Repository mismatch');
    });

    it('stops, also in a dry run, when Apify hides the versions from the token', async () => {
        const { versionNumber, sourceType, buildTag } = defaultVersion;
        actorInfo = makeActorInfo();
        actorInfo.versions = [{ versionNumber, sourceType, buildTag } as ApifyClientTypes.ActorVersion];
        await expect(setup(true)).rejects.toThrow('needs a token that can change the Actor');
        expect(createVersion).not.toHaveBeenCalled();
    });

    it('explains that it needs a token that can change the Actor', async () => {
        actorInfo = makeActorInfo();
        createVersion.mockRejectedValueOnce(
            Object.assign(Object.create(ApifyApiError.prototype) as ApifyApiError, {
                statusCode: 403,
                message: 'Insufficient permissions',
            }),
        );
        await expect(setup()).rejects.toThrow("The token isn't allowed to change the Actor");
    });
});
