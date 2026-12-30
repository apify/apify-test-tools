import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type * as ApifyClientTypes from 'apify-client';
import { ActorSourceType, ApifyApiError, ApifyClient } from 'apify-client';
import type { MockInstance } from 'vitest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    ApifyBuilder,
    assertEnvVarsMatchDefaultVersion,
    assertRepoUrlMatchesDefaultVersion,
    buildActors,
    buildOrReuseActors,
    deleteOldBuilds,
    resolveDefaultVersion,
    runAndSummarizeBuilds,
    runBuilds,
} from '../../../bin/build.js';
import * as Git from '../../../bin/git.js';
import { logger } from '../../../bin/logger.js';
import type { ActorConfig } from '../../../bin/types.js';
import { ExistingDir, ExistingFile, RelativeDir } from '../../../bin/utils/path/repo-relative.js';

// Only the client is faked, so the tests exercise the real builder code against a stubbed API
vi.mock('apify-client', async (importOriginal) => {
    const actual = await importOriginal<typeof ApifyClientTypes>();
    return { ...actual, ApifyClient: vi.fn() };
});

const ACTOR = 'owner/actor';
const REPO_URL = 'git@github.com:owner/repo';

const makeActorInfo = (overrides: Partial<ApifyClientTypes.Actor> = {}): ApifyClientTypes.Actor =>
    ({
        defaultRunOptions: { build: 'latest' },
        taggedBuilds: { latest: { buildNumber: '0.1.5' } },
        versions: [
            { versionNumber: '0.1', sourceType: ActorSourceType.GitRepo, gitRepoUrl: `${REPO_URL}#master:actors/a` },
        ],
        ...overrides,
    }) as unknown as ApifyClientTypes.Actor;

/** What a token with limited permissions gets for a version. */
const hideSource = ({ versionNumber, sourceType, buildTag }: ApifyClientTypes.ActorVersion) =>
    ({ versionNumber, sourceType, buildTag }) as ApifyClientTypes.ActorVersion;

describe('resolveDefaultVersion', () => {
    it('should resolve the version the default build tag points to', () => {
        const { defaultBuildTag, defaultBuildNumber, defaultVersionNumber, defaultVersion } = resolveDefaultVersion(
            ACTOR,
            makeActorInfo(),
        );
        expect(defaultBuildTag).toBe('latest');
        expect(defaultBuildNumber).toBe('0.1.5');
        expect(defaultVersionNumber).toBe('0.1');
        expect(defaultVersion?.versionNumber).toBe('0.1');
    });

    it('should explain the setup requirement when there is no default build', () => {
        expect(() => resolveDefaultVersion(ACTOR, makeActorInfo({ taggedBuilds: {} }))).toThrow(
            'every Actor needs at least one build under its default build tag',
        );
    });
});

describe('assertRepoUrlMatchesDefaultVersion', () => {
    const { defaultVersion } = resolveDefaultVersion(ACTOR, makeActorInfo());

    it('should pass when the repositories match in a different URL form', () => {
        expect(() =>
            assertRepoUrlMatchesDefaultVersion(ACTOR, defaultVersion, 'https://github.com/owner/repo.git'),
        ).not.toThrow();
    });

    it('should pass with a warning when Apify hides the Git URL from the token', () => {
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        assertRepoUrlMatchesDefaultVersion(ACTOR, hideSource(defaultVersion!), 'git@github.com:fork/repo');
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('the repository could not be checked'));
        warn.mockRestore();
    });

    it('should throw when the remote points to a different repository', () => {
        expect(() => assertRepoUrlMatchesDefaultVersion(ACTOR, defaultVersion, 'git@github.com:fork/repo')).toThrow(
            'Repository mismatch',
        );
    });

    it('should throw when the default version is not built from a Git repository', () => {
        const sourceFilesVersion: ApifyClientTypes.ActorVersion = {
            versionNumber: '0.1',
            sourceType: ActorSourceType.SourceFiles,
            sourceFiles: [],
        };
        expect(() => assertRepoUrlMatchesDefaultVersion(ACTOR, sourceFilesVersion, REPO_URL)).toThrow(
            'has source type "SOURCE_FILES"',
        );
    });

    it('should throw when the default version no longer exists', () => {
        expect(() => assertRepoUrlMatchesDefaultVersion(ACTOR, undefined, REPO_URL)).toThrow('no longer exists');
    });
});

describe('runBuilds version number', () => {
    // Only the name and folder of the Actor matter here, the builder is stubbed
    const actorConfig = { actorFullName: ACTOR, folder: { isRoot: () => true } } as unknown as ActorConfig;
    // Restored after each test, so the stub never reaches the tests that run the real builder
    afterEach(() => {
        vi.mocked(ApifyBuilder.fromActorConfig).mockRestore();
    });

    const dryRunBuild = async (versionNumber: string, actorInfo = makeActorInfo()) => {
        vi.spyOn(ApifyBuilder, 'fromActorConfig').mockReturnValue({
            getActorInfo: async () => actorInfo,
        } as unknown as ApifyBuilder);
        const result = await runBuilds({
            actorConfigs: [actorConfig],
            versionNumber,
            repoUrl: REPO_URL,
            shouldVerifyRepoUrl: false,
            branch: 'master',
            dryRun: true,
        });
        if (Array.isArray(result)) throw new Error('A dry run must return a plan, not builds');
        return result.builds[0].versionNumber;
    };

    it('builds the version it is given', async () => {
        await expect(dryRunBuild('0.99')).resolves.toBe('0.99');
    });

    it("resolves default to the version the Actor's default build tag points to", async () => {
        await expect(dryRunBuild('default')).resolves.toBe('0.1');
    });

    it('warns when the default version does not give its builds the default build tag', async () => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        await dryRunBuild('default');
        // The fixture's version 0.1 has no build tag of its own
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('users keep running the previous build'));
    });

    it('warns when a version given by number has the default build tag, but builds it', async () => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const versions = [
            { versionNumber: '0.1', buildTag: 'latest', sourceType: ActorSourceType.GitRepo },
            { versionNumber: '0.99', buildTag: 'latest', sourceType: ActorSourceType.GitRepo },
        ];
        const info = makeActorInfo({ versions } as Partial<ApifyClientTypes.Actor>);
        await expect(dryRunBuild('0.99', info)).resolves.toBe('0.99');
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('so this build goes to users'));
    });

    it('does not warn when the default version gives its builds the default build tag', async () => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const versions = [{ versionNumber: '0.1', buildTag: 'latest', sourceType: ActorSourceType.GitRepo }];
        await dryRunBuild('default', makeActorInfo({ versions } as Partial<ApifyClientTypes.Actor>));
        expect(warnSpy).not.toHaveBeenCalled();
    });
});

describe('runAndSummarizeBuilds', () => {
    // Resolves or rejects only after the other Actor's failure, like a build that is still waiting to clone
    const later = async () =>
        new Promise((resolve) => {
            setTimeout(resolve, 20);
        });
    const [first, sibling] = ['owner/first', 'owner/sibling'].map(
        (actorFullName) => ({ actorFullName, buildTokenEnvVar: 'TEST_TOKEN' }) as ActorConfig,
    );
    const buildDataOf = ({ actorFullName }: ActorConfig) => ({
        buildId: actorFullName,
        actorRawId: 'id',
        buildNumber: '0.99.1',
        actorFullName,
    });
    let finished: string[];

    beforeEach(() => {
        finished = [];
        vi.stubEnv('TEST_TOKEN', 'token');
        vi.mocked(ApifyClient).mockImplementation(function () {
            return {
                build: (buildId: string) => ({
                    waitForFinish: async () => {
                        if (buildId === first.actorFullName) return { status: 'FAILED', buildNumber: '0.99.1' };
                        await later();
                        finished.push(buildId);
                        return { status: 'SUCCEEDED', buildNumber: '0.99.1' };
                    },
                    log: () => ({ get: async () => 'log' }),
                }),
            };
        } as never);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it('fails on a failed build only once the other builds finished', async () => {
        await expect(
            runAndSummarizeBuilds([first, sibling], 'BUILDS', async (config) => buildDataOf(config)),
        ).rejects.toThrow('failed');
        expect(finished).toStrictEqual([sibling.actorFullName]);
    });

    it('waits for the builds that started when another one could not be started', async () => {
        await expect(
            runAndSummarizeBuilds([first, sibling], 'BUILDS', async (config) => {
                if (config === first) throw new Error('Refused to start');
                await later();
                return buildDataOf(config);
            }),
        ).rejects.toThrow('Refused to start');
        expect(finished).toStrictEqual([sibling.actorFullName]);
    });
});

describe('buildActors', () => {
    it('builds nothing and needs no branch or repository when there are no Actors', async () => {
        const branchSpy = vi.spyOn(Git, 'getCurrentBranch');
        const repoSpy = vi.spyOn(Git, 'resolveRepoUrl');

        await expect(buildActors({ actorConfigs: [], versionNumber: '0.99', dryRun: false })).resolves.toStrictEqual(
            [],
        );
        // A dry run keeps the dry-run shape even with nothing to build
        await expect(buildActors({ actorConfigs: [], versionNumber: '0.99', dryRun: true })).resolves.toStrictEqual({
            dryRun: true,
            builds: [],
        });
        expect(branchSpy).not.toHaveBeenCalled();
        expect(repoSpy).not.toHaveBeenCalled();
    });
});

describe('assertEnvVarsMatchDefaultVersion', () => {
    const makeVersion = (versionNumber: string, names: string[]): ApifyClientTypes.ActorVersion => ({
        versionNumber,
        sourceType: ActorSourceType.GitRepo,
        gitRepoUrl: REPO_URL,
        envVars: names.map((name) => ({ name, isSecret: true })),
    });
    const makeActorInfoWithEnvVars = (defaultNames: string[], testNames?: string[]) =>
        makeActorInfo({
            versions: [makeVersion('0.1', defaultNames), ...(testNames ? [makeVersion('0.99', testNames)] : [])],
        });
    const check = (actorInfo: ApifyClientTypes.Actor, versionNumber = '0.99') =>
        assertEnvVarsMatchDefaultVersion(
            ACTOR,
            actorInfo,
            resolveDefaultVersion(ACTOR, actorInfo).defaultVersion,
            versionNumber,
        );

    it('should pass when the names match in any order, whatever the values', () => {
        expect(() => check(makeActorInfoWithEnvVars(['A', 'B'], ['B', 'A']))).not.toThrow();
    });

    it('should warn that it could not check when Apify hides the env vars from the token', () => {
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const actorInfo = makeActorInfoWithEnvVars(['A'], ['B']);
        check({ ...actorInfo, versions: actorInfo.versions.map(hideSource) });
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('could NOT be checked'));
        warn.mockRestore();
    });

    it('should pass for the default version itself', () => {
        expect(() => check(makeActorInfoWithEnvVars(['A']), '0.1')).not.toThrow();
    });

    it('should pass when neither version has env vars', () => {
        expect(() => check(makeActorInfo())).not.toThrow();
    });

    it('should list the missing and extra names', () => {
        expect(() => check(makeActorInfoWithEnvVars(['A', 'B'], ['B', 'C']))).toThrow(
            'Env vars of version 0.99 are out of sync with default version 0.1 (missing A; extra C)',
        );
    });

    it('should ask to create the version when it does not exist yet', () => {
        expect(() => check(makeActorInfoWithEnvVars(['A']))).toThrow("Version 0.99 doesn't exist yet");
    });

    it('should throw when the default version no longer exists', () => {
        expect(() => assertEnvVarsMatchDefaultVersion(ACTOR, makeActorInfo(), undefined, '0.99')).toThrow(
            'no longer exists',
        );
    });
});

describe('dry run', () => {
    const TOKEN_ENV_VAR = 'APIFY_TOKEN_OWNER';
    const originalCwd = process.cwd();
    let fixtureRoot: string;
    let actorConfig: ActorConfig;

    // ExistingDir checks the folder exists, so the config is built inside a throwaway repo root
    beforeAll(() => {
        fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'apify-build-dry-run-'));
        process.chdir(fixtureRoot);
        fs.mkdirSync('actors/a/.actor', { recursive: true });
        fs.writeFileSync('actors/a/.actor/actor.json', '{}');
        actorConfig = {
            actorFullName: ACTOR,
            folder: new ExistingDir('actors/a'),
            buildTokenEnvVar: TOKEN_ENV_VAR,
            testTokenEnvVar: TOKEN_ENV_VAR,
            actorJson: {
                file: new ExistingFile('actors/a/.actor/actor.json'),
                dockerContextDir: new RelativeDir('actors/a'),
            },
            dockerContextDir: new RelativeDir('actors/a'),
            contextPaths: [new RelativeDir('actors/a')],
        };
    });

    afterAll(() => {
        process.chdir(originalCwd);
        fs.rmSync(fixtureRoot, { recursive: true, force: true });
    });
    const deleteBuild = vi.fn();
    const startBuild = vi.fn();
    const createVersion = vi.fn();
    const buildClient = vi.fn(() => ({ delete: deleteBuild }));
    const deleteRecord = vi.fn();

    let actorInfo: ApifyClientTypes.Actor;

    beforeEach(() => {
        vi.stubEnv(TOKEN_ENV_VAR, 'token');
        actorInfo = makeActorInfo();
        const fakeClient = {
            actor: () => ({
                get: async () => actorInfo,
                // Old enough to be deleted, and not the default build 0.1.5
                builds: () => ({
                    list: async () => ({ items: [{ id: 'old-build', buildNumber: '0.0.1', startedAt: new Date(0) }] }),
                }),
                versions: () => ({ create: createVersion }),
                version: () => ({ update: createVersion }),
                build: startBuild,
            }),
            build: buildClient,
            keyValueStore: () => ({
                get: async () => ({ id: 'store' }),
                listKeys: async () => ({
                    items: [
                        { key: 'version-0.98-2020-01-01-0123456789abcdef.zip' },
                        { key: `version-0.98-${new Date().toISOString().slice(0, 10)}-0123456789abcdef.zip` },
                        { key: 'version-0.98.zip' },
                        // Not written by `uploadSourceZip`, so not ours to judge
                        { key: 'notes.zip' },
                    ],
                }),
                deleteRecord,
            }),
        };
        vi.mocked(ApifyClient).mockImplementation(function () {
            return fakeClient;
        } as never);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.clearAllMocks();
    });

    const runDryBuilds = async (requireEnvVarsInSync = false) =>
        runBuilds({
            actorConfigs: [actorConfig],
            repoUrl: REPO_URL,
            shouldVerifyRepoUrl: true,
            branch: 'feature',
            dryRun: true,
            versionNumber: '0.99',
            requireEnvVarsInSync,
        });

    it('should return a build plan without creating versions or builds', async () => {
        expect(await runDryBuilds()).toEqual({
            dryRun: true,
            builds: [
                {
                    actorFullName: ACTOR,
                    versionNumber: '0.99',
                    gitRepoUrl: `${REPO_URL}#feature:actors/a`,
                    // The fixture has no version 0.99, so it's created
                    updatesVersion: true,
                },
            ],
        });
        expect(createVersion).not.toHaveBeenCalled();
        expect(startBuild).not.toHaveBeenCalled();
    });

    it('should still require the Apify token', async () => {
        vi.stubEnv(TOKEN_ENV_VAR, '');
        await expect(runDryBuilds()).rejects.toThrow(`Env var ${TOKEN_ENV_VAR} is not set`);
    });

    it('should still check the repository URL', async () => {
        await expect(
            runBuilds({
                actorConfigs: [actorConfig],
                repoUrl: 'git@github.com:fork/repo',
                shouldVerifyRepoUrl: true,
                branch: 'feature',
                dryRun: true,
                versionNumber: '0.99',
            }),
        ).rejects.toThrow('Repository mismatch');
    });

    describe('with the default version holding an env var the test version lacks', () => {
        beforeEach(() => {
            actorInfo = makeActorInfo({
                versions: [
                    {
                        versionNumber: '0.1',
                        sourceType: ActorSourceType.GitRepo,
                        gitRepoUrl: REPO_URL,
                        envVars: [{ name: 'API_KEY', isSecret: true }],
                    },
                ],
            });
        });

        it('should still check the env vars when asked to', async () => {
            await expect(runDryBuilds(true)).rejects.toThrow('missing API_KEY');
        });

        it('should not check the env vars unless asked to', async () => {
            await expect(runDryBuilds()).resolves.toMatchObject({ dryRun: true });
        });
    });

    describe('building from a fixed source branch', () => {
        const PR_TESTING_URL = `${REPO_URL}#apify-test-tools/pr-testing:actors/a`;
        // null leaves the test version out
        const withTestVersion = (testVersion: Partial<ApifyClientTypes.ActorVersion> | null = {}) => {
            actorInfo = makeActorInfo({
                versions: [
                    {
                        versionNumber: '0.1',
                        sourceType: ActorSourceType.GitRepo,
                        gitRepoUrl: `${REPO_URL}#master:actors/a`,
                        buildTag: 'latest',
                    },
                    ...(testVersion
                        ? [
                              {
                                  versionNumber: '0.99',
                                  sourceType: ActorSourceType.GitRepo,
                                  gitRepoUrl: PR_TESTING_URL,
                                  buildTag: 'pr-testing',
                                  ...testVersion,
                              } as ApifyClientTypes.ActorVersion,
                          ]
                        : []),
                ],
            });
        };
        const runFixedBuilds = async (versionNumber = '0.99') => {
            const result = await runBuilds({
                actorConfigs: [actorConfig],
                repoUrl: REPO_URL,
                shouldVerifyRepoUrl: true,
                branch: 'apify-test-tools/pr-testing',
                isFixedSourceBranch: true,
                dryRun: true,
                versionNumber,
            });
            if (Array.isArray(result)) throw new Error('A dry run must return a plan, not builds');
            return result.builds[0];
        };

        it('builds a version that already points at the branch as it is', async () => {
            withTestVersion();
            await expect(runFixedBuilds()).resolves.toStrictEqual({
                actorFullName: ACTOR,
                versionNumber: '0.99',
                gitRepoUrl: PR_TESTING_URL,
                updatesVersion: false,
            });
        });

        it('points the version at the branch first when it points elsewhere', async () => {
            withTestVersion({ gitRepoUrl: `${REPO_URL}#old-pr:actors/a` });
            await expect(runFixedBuilds()).resolves.toMatchObject({ updatesVersion: true });
        });

        it('fails when the version does not exist, since building would create it without env vars or build tag', async () => {
            withTestVersion(null);
            await expect(runFixedBuilds()).rejects.toThrow(
                "Version 0.99 doesn't exist. Create it once in Apify Console",
            );
        });

        it('fails when the test version carries the default build tag', async () => {
            withTestVersion({ buildTag: 'latest' });
            await expect(runFixedBuilds()).rejects.toThrow('has the default build tag "latest"');
        });

        it('fails on the default build tag also when an earlier build made the test version the default one', async () => {
            withTestVersion({ buildTag: 'latest' });
            actorInfo.taggedBuilds = { latest: { buildId: 'pr-build', buildNumber: '0.99.1' } };
            await expect(runFixedBuilds()).rejects.toThrow('has the default build tag "latest"');
        });

        it('allows the default build tag when the default version is asked for', async () => {
            withTestVersion();
            await expect(runFixedBuilds('default')).resolves.toMatchObject({ versionNumber: '0.1' });
        });
    });

    it('should skip the version update when the version already has the source, in another URL form', async () => {
        actorInfo = makeActorInfo({
            versions: [
                {
                    versionNumber: '0.1',
                    sourceType: ActorSourceType.GitRepo,
                    gitRepoUrl: `${REPO_URL}#master:actors/a`,
                },
                {
                    versionNumber: '0.99',
                    sourceType: ActorSourceType.GitRepo,
                    gitRepoUrl: 'https://github.com/owner/repo.git#feature:actors/a',
                },
            ],
        });
        await expect(runDryBuilds()).resolves.toMatchObject({ builds: [{ updatesVersion: false }] });
    });

    it('should not delete old builds', async () => {
        await deleteOldBuilds([actorConfig], { dryRun: true });
        expect(deleteBuild).not.toHaveBeenCalled();
        expect(deleteRecord).not.toHaveBeenCalled();
    });

    it('should delete old builds outside of a dry run', async () => {
        await deleteOldBuilds([actorConfig], { dryRun: false });
        expect(buildClient).toHaveBeenCalledWith('old-build');
        expect(deleteBuild).toHaveBeenCalledTimes(1);
    });

    it('should delete the old dated source zips and the undated one from before they were dated', async () => {
        await deleteOldBuilds([actorConfig], { dryRun: false });
        expect(deleteRecord.mock.calls).toStrictEqual([
            ['version-0.98-2020-01-01-0123456789abcdef.zip'],
            ['version-0.98.zip'],
        ]);
    });
});

describe('runBuilds with a source that Apify hides from the token', () => {
    const TOKEN_ENV_VAR = 'APIFY_TOKEN_BUILD';
    const COMMIT = 'a'.repeat(40);
    const OTHER_COMMIT = 'b'.repeat(40);
    const actorConfig = {
        actorFullName: ACTOR,
        buildTokenEnvVar: TOKEN_ENV_VAR,
        folder: { isRoot: () => true },
    } as ActorConfig;
    const updateVersion = vi.fn();
    const startBuild = vi.fn(async () => ({ id: 'build-id', actId: 'actor-id', buildNumber: '0.99.3' }));
    let gitCommitId: string | undefined;
    let warn: MockInstance<typeof logger.warn>;

    beforeEach(() => {
        gitCommitId = COMMIT;
        vi.stubEnv(TOKEN_ENV_VAR, 'token');
        warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        vi.spyOn(Git, 'resolveCommitSha').mockResolvedValue(COMMIT);
        const refused = Object.assign(Object.create(ApifyApiError.prototype) as ApifyApiError, {
            statusCode: 403,
            message: 'Insufficient permissions for the Actor',
        });
        updateVersion.mockRejectedValue(refused);
        const versions = [
            { versionNumber: '0.1', sourceType: ActorSourceType.GitRepo, buildTag: 'latest' },
            { versionNumber: '0.99', sourceType: ActorSourceType.GitRepo, buildTag: 'pr-testing' },
        ] as ApifyClientTypes.ActorVersion[];
        vi.mocked(ApifyClient).mockImplementation(function () {
            return {
                actor: () => ({
                    get: async () => makeActorInfo({ versions }),
                    version: () => ({ update: updateVersion }),
                    build: startBuild,
                }),
                build: () => ({
                    waitForFinish: async () => ({ status: 'SUCCEEDED', buildNumber: '0.99.3', gitCommitId }),
                }),
            };
        } as never);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        vi.clearAllMocks();
    });

    const run = async (options: Partial<Parameters<typeof runBuilds>[0]> = {}) =>
        runBuilds({
            actorConfigs: [actorConfig],
            repoUrl: REPO_URL,
            shouldVerifyRepoUrl: true,
            branch: 'apify-test-tools/pr-testing',
            isFixedSourceBranch: true,
            sourceCommit: COMMIT,
            dryRun: false,
            versionNumber: '0.99',
            ...options,
        });
    const runDefault = async (options: Partial<Parameters<typeof runBuilds>[0]> = {}) =>
        run({
            versionNumber: 'default',
            branch: 'master',
            isFixedSourceBranch: false,
            sourceCommit: undefined,
            ...options,
        });

    it('builds the version as it is, and passes when it cloned the source commit', async () => {
        await expect(run()).resolves.toMatchObject([{ buildId: 'build-id' }]);
        expect(updateVersion).not.toHaveBeenCalled();
    });

    it('says in a dry run that it cannot see where the version points', async () => {
        await expect(run({ dryRun: true })).resolves.toMatchObject({
            builds: [{ updatesVersion: false, isSourceHidden: true }],
        });
    });

    it('fails when the build cloned another commit, e.g. since the version points at another branch', async () => {
        gitCommitId = OTHER_COMMIT;
        await expect(run()).rejects.toThrow(`was built from commit ${OTHER_COMMIT}, not from ${COMMIT}`);
    });

    it('warns when Apify does not say which commit was built', async () => {
        gitCommitId = undefined;
        await expect(run()).resolves.toHaveLength(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("didn't return the commit of build 0.99.3"));
    });

    it('builds the default version as it is, comparing the commit with the checked-out one', async () => {
        await expect(runDefault()).resolves.toHaveLength(1);
        expect(updateVersion).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('was built from commit'));
    });

    it('only warns when the default version built another commit, which a later push can cause', async () => {
        gitCommitId = OTHER_COMMIT;
        await expect(runDefault()).resolves.toHaveLength(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(`was built from commit ${OTHER_COMMIT}`));
    });

    it.each([
        ['a test version has to move to the checked-out branch', { versionNumber: '0.99' }],
        ['the Actor is moved to another repository with --repo-url', { shouldVerifyRepoUrl: false }],
    ])('does not build when %s, which the token cannot do', async (_case, options) => {
        await expect(runDefault(options)).rejects.toThrow("the token isn't allowed to change the Actor");
        expect(startBuild).not.toHaveBeenCalled();
    });
});

describe('buildFromLocalSource', () => {
    // Retries pause for a random while; no need to sit through it
    beforeEach(() => {
        vi.spyOn(Math, 'random').mockReturnValue(0);
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.clearAllMocks();
    });

    // The build's own record says which zip it took. `takenUrls` are what successive builds report.
    const fakeBuilder = (takenUrls: (key: string) => string[]) => {
        let uploadedKey = '';
        let started = 0;
        const abort = vi.fn(async () => undefined);
        const deleteRecord = vi.fn(async (_key: string) => undefined);
        const updateVersion = vi.fn();
        vi.mocked(ApifyClient).mockImplementation(function () {
            return {
                actor: () => ({
                    get: async () => makeActorInfo({ versions: [{ versionNumber: '0.98' }] } as never),
                    version: () => ({ update: updateVersion }),
                    build: async () => ({ id: `build-${++started}`, actId: 'act', buildNumber: `0.98.${started}` }),
                }),
                keyValueStores: () => ({ getOrCreate: async () => ({ id: 'store' }) }),
                keyValueStore: () => ({
                    setRecord: async ({ key }: { key: string }) => {
                        uploadedKey = key;
                    },
                    getRecordPublicUrl: async (key: string) => `https://api.example/records/${key}?signature=s`,
                    deleteRecord,
                }),
                build: (id: string) => ({
                    get: async () => ({
                        actVersion: { tarballUrl: takenUrls(uploadedKey)[Number(id.split('-')[1]) - 1] },
                    }),
                    abort,
                    waitForFinish: async () => ({ status: 'SUCCEEDED', buildNumber: id }),
                }),
            };
        } as never);
        return {
            builder: ApifyBuilder.fromToken('token', ACTOR),
            abort,
            updateVersion,
            deleteRecord,
            uploadedKey: () => uploadedKey,
        };
    };

    it('should build again when a concurrent build pointed the version elsewhere in between', async () => {
        const { builder, abort, updateVersion, deleteRecord, uploadedKey } = fakeBuilder((key) => [
            'https://api.example/records/version-0.98-2026-01-01-ffffffffffffffff.zip?signature=s',
            `https://api.example/records/${key}?signature=s`,
        ]);

        const build = await builder.buildFromLocalSource(Buffer.from('zip'));

        expect(build.buildNumber).toBe('0.98.2');
        expect(updateVersion).toHaveBeenCalledTimes(2);
        // The build of the other source is of no use to us
        expect(abort).toHaveBeenCalledTimes(1);
        expect(deleteRecord.mock.calls).toStrictEqual([[uploadedKey()]]);
    });

    it('should give up when the version never stays put', async () => {
        const { builder, deleteRecord, uploadedKey } = fakeBuilder(() =>
            Array<string>(10).fill('https://api.example/records/other.zip'),
        );

        await expect(builder.buildFromLocalSource(Buffer.from('zip'))).rejects.toThrow('gave up after 8 attempts');
        expect(deleteRecord.mock.calls).toStrictEqual([[uploadedKey()]]);
    });
});

describe('buildOrReuseActors', () => {
    const TOKEN_ENV_VAR = 'APIFY_TOKEN_REUSE';
    const config = (actorFullName: string) =>
        ({ actorFullName, buildTokenEnvVar: TOKEN_ENV_VAR, folder: { isRoot: () => true } }) as unknown as ActorConfig;
    const stored = { buildId: 'b1', actorRawId: 'raw-a', buildNumber: '0.99.4' };
    let builds: Record<string, unknown>;

    beforeEach(() => {
        vi.stubEnv(TOKEN_ENV_VAR, 'token');
        builds = { b1: { status: 'SUCCEEDED', actId: 'raw-a', buildNumber: '0.99.4' } };
        vi.mocked(ApifyClient).mockImplementation(function () {
            return {
                actor: () => ({ get: async () => makeActorInfo() }),
                build: (id: string) => ({ get: async () => builds[id] }),
            };
        } as never);
        vi.spyOn(Git, 'getCurrentBranch').mockResolvedValue('feature');
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    const run = async (targets: Parameters<typeof buildOrReuseActors>[0]['targets']) =>
        buildOrReuseActors({
            targets,
            // Unique, like the configs build reads by name
            actorConfigs: [...new Set(targets.map(({ actorFullName }) => actorFullName))].map(config),
            versionNumber: '0.99',
            repoUrl: REPO_URL,
            dryRun: false,
        });
    // A dry run, so a build the reuse falls back to is planned rather than started
    const planned = async (targets: Parameters<typeof buildOrReuseActors>[0]['targets']) => {
        const result = await buildOrReuseActors({
            targets,
            actorConfigs: [...new Set(targets.map(({ actorFullName }) => actorFullName))].map(config),
            versionNumber: '0.99',
            repoUrl: REPO_URL,
            dryRun: true,
        });
        if (Array.isArray(result)) throw new Error('A dry run must return a plan');
        return result.builds.map(({ actorFullName }) => actorFullName);
    };

    it('passes the default build through, which test runs on the default build', async () => {
        await expect(run([{ actorFullName: 'owner/a', build: 'default' }])).resolves.toStrictEqual([
            { actorFullName: 'owner/a' },
        ]);
    });

    it('passes a stored build through while it exists and succeeded', async () => {
        await expect(run([{ actorFullName: 'owner/a', build: stored }])).resolves.toStrictEqual([
            { actorFullName: 'owner/a', ...stored },
        ]);
    });

    it.each([
        ['no longer exists', undefined],
        ['failed', { status: 'FAILED', actId: 'raw-a', buildNumber: '0.99.4' }],
        ['belongs to another Actor', { status: 'SUCCEEDED', actId: 'raw-b', buildNumber: '0.99.4' }],
    ])('builds again when the stored build %s', async (_, found) => {
        builds.b1 = found;
        await expect(planned([{ actorFullName: 'owner/a', build: stored }])).resolves.toStrictEqual(['owner/a']);
    });

    it('builds an Actor listed with two different builds', async () => {
        await expect(
            planned([
                { actorFullName: 'owner/a', build: 'default' },
                { actorFullName: 'owner/a', build: stored },
            ]),
        ).resolves.toStrictEqual(['owner/a']);
    });

    it('reuses the build of an Actor listed twice with the same build', async () => {
        await expect(
            run([
                { actorFullName: 'owner/a', build: stored },
                { actorFullName: 'owner/a', build: { ...stored } },
            ]),
        ).resolves.toStrictEqual([{ actorFullName: 'owner/a', ...stored }]);
    });

    it('builds an Actor that is also listed without a build', async () => {
        await expect(
            planned([{ actorFullName: 'owner/a', build: 'default' }, { actorFullName: 'owner/a' }]),
        ).resolves.toStrictEqual(['owner/a']);
    });
});

describe('createVersionAndBuild', () => {
    const TOKEN_ENV_VAR = 'APIFY_TOKEN_BUILD';
    const createVersion = vi.fn();
    const updateVersion = vi.fn();
    const startBuild = vi.fn(async () => ({ id: 'build-id', actId: 'actor-id', buildNumber: '0.99.3' }));
    const actorInfo = makeActorInfo({
        versions: [
            {
                versionNumber: '0.99',
                sourceType: ActorSourceType.GitRepo,
                gitRepoUrl: `${REPO_URL}#apify-test-tools/pr-testing`,
            },
        ],
    });
    const version: ApifyClientTypes.ActorVersion = {
        versionNumber: '0.99',
        sourceType: ActorSourceType.GitRepo,
        gitRepoUrl: `${REPO_URL}#feature`,
    };
    let builder: ApifyBuilder;

    beforeEach(() => {
        vi.stubEnv(TOKEN_ENV_VAR, 'token');
        vi.mocked(ApifyClient).mockImplementation(function () {
            return {
                actor: () => ({
                    get: async () => actorInfo,
                    versions: () => ({ create: createVersion }),
                    version: () => ({ update: updateVersion }),
                    build: startBuild,
                }),
            };
        } as never);
        builder = ApifyBuilder.fromActorConfig({
            actorFullName: ACTOR,
            buildTokenEnvVar: TOKEN_ENV_VAR,
        } as ActorConfig);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.clearAllMocks();
    });

    it('updates the version before building by default', async () => {
        await builder.createVersionAndBuild('0.99', version, true, actorInfo);
        expect(updateVersion).toHaveBeenCalledWith(version);
        expect(startBuild).toHaveBeenCalledWith('0.99', { useCache: true });
    });

    it('only builds when told the version already has its source', async () => {
        await expect(builder.createVersionAndBuild('0.99', version, true, actorInfo, false)).resolves.toMatchObject({
            buildId: 'build-id',
        });
        expect(updateVersion).not.toHaveBeenCalled();
        expect(createVersion).not.toHaveBeenCalled();
        expect(startBuild).toHaveBeenCalledOnce();
    });

    it('explains an update the token is not allowed to make, and does not build', async () => {
        const refused = Object.assign(Object.create(ApifyApiError.prototype) as ApifyApiError, {
            statusCode: 403,
            message: 'Insufficient permissions for the Actor',
        });
        updateVersion.mockRejectedValueOnce(refused);
        await expect(builder.createVersionAndBuild('0.99', version, true, actorInfo)).rejects.toThrow(
            `Can't point version 0.99 at ${REPO_URL}#feature: the token isn't allowed to change the Actor`,
        );
        expect(startBuild).not.toHaveBeenCalled();
    });

    it('passes other update errors through', async () => {
        updateVersion.mockRejectedValueOnce(new Error('network down'));
        await expect(builder.createVersionAndBuild('0.99', version, true, actorInfo)).rejects.toThrow('network down');
    });
});
