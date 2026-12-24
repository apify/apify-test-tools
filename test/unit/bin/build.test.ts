import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type * as ApifyClientTypes from 'apify-client';
import { ActorSourceType, ApifyClient } from 'apify-client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    ApifyBuilder,
    assertEnvVarsMatchDefaultVersion,
    assertRepoUrlMatchesDefaultVersion,
    buildActors,
    buildOrReuseActors,
    deleteOldBuilds,
    resolveDefaultVersion,
    runBuilds,
} from '../../../bin/build.js';
import { runBuildsFromLocal } from '../../../bin/from-local-files/build-from-local.js';
import * as Git from '../../../bin/git.js';
import { logger } from '../../../bin/logger.js';
import type { ActorConfig } from '../../../bin/types.js';
import * as Utils from '../../../bin/utils.js';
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

    it('does not warn when the default version gives its builds the default build tag', async () => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const versions = [{ versionNumber: '0.1', buildTag: 'latest', sourceType: ActorSourceType.GitRepo }];
        await dryRunBuild('default', makeActorInfo({ versions } as Partial<ApifyClientTypes.Actor>));
        expect(warnSpy).not.toHaveBeenCalled();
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

    it('should report missing env vars when the version does not exist', () => {
        expect(() => check(makeActorInfoWithEnvVars(['A']))).toThrow('missing A');
    });

    it('should throw when the default version no longer exists', () => {
        expect(() => assertEnvVarsMatchDefaultVersion(ACTOR, makeActorInfo(), undefined, '0.99')).toThrow(
            'no longer exists',
        );
    });
});

describe('build execution and dry run', () => {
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
    const SOURCE_ZIP = { key: 'source.zip', url: 'https://example.com/records/source.zip' };
    const deleteBuild = vi.fn();
    const startBuild = vi.fn();
    const makeCreatedVersion = (version: ApifyClientTypes.ActorVersion): ApifyClientTypes.FinalActorVersion => {
        if (!version.versionNumber) throw new Error('Version creation requires a version number');
        return { ...version, versionNumber: version.versionNumber, buildTag: 'test' };
    };
    const createVersion =
        vi.fn<(version: ApifyClientTypes.ActorVersion) => Promise<ApifyClientTypes.FinalActorVersion>>();
    const updateVersion = vi.fn();
    const buildClient = vi.fn(() => ({
        delete: deleteBuild,
        waitForFinish: async () => ({ status: 'SUCCEEDED', buildNumber: '0.99.1' }),
        // Builds from local source check that the build took their zip
        get: async () => ({ actVersion: { tarballUrl: SOURCE_ZIP.url } }),
    }));
    const deleteRecord = vi.fn(async (_key: string) => undefined);

    let actorInfo: ApifyClientTypes.Actor;

    beforeEach(() => {
        vi.stubEnv(TOKEN_ENV_VAR, 'token');
        actorInfo = makeActorInfo();
        createVersion.mockImplementation(async (version) => makeCreatedVersion(version));
        startBuild.mockResolvedValue({ id: 'build-id', actId: 'actor-id', buildNumber: '0.99.1' });
        const fakeClient = {
            actor: () => ({
                get: async () => actorInfo,
                // Old enough to be deleted, and not the default build 0.1.5
                builds: () => ({
                    list: async () => ({ items: [{ id: 'old-build', buildNumber: '0.0.1', startedAt: new Date(0) }] }),
                }),
                versions: () => ({ create: createVersion }),
                version: () => ({ update: updateVersion }),
                build: startBuild,
            }),
            build: buildClient,
            keyValueStores: () => ({ getOrCreate: async () => ({ id: 'store' }) }),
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
        vi.restoreAllMocks();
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
            actorInfo.versions.push({
                versionNumber: '0.99',
                sourceType: ActorSourceType.GitRepo,
                gitRepoUrl: REPO_URL,
            });
            await expect(runDryBuilds(true)).rejects.toThrow('missing API_KEY');
        });

        it('should report the planned creation and reject missing env vars in a dry run', async () => {
            const info = vi.spyOn(logger, 'info');
            await expect(runDryBuilds(true)).rejects.toThrow('missing API_KEY');
            expect(info).toHaveBeenCalledWith(expect.stringContaining('Would create version 0.99'));
            expect(createVersion).not.toHaveBeenCalled();
            expect(updateVersion).not.toHaveBeenCalled();
            expect(startBuild).not.toHaveBeenCalled();
        });

        it('should not check the env vars unless asked to', async () => {
            await expect(runDryBuilds()).resolves.toMatchObject({ dryRun: true });
        });
    });

    describe.each(['git', 'local'] as const)('%s build version creation', (source) => {
        const versionNumber = source === 'git' ? '0.99' : '0.98';
        const run = async (dryRun = false, requireEnvVarsInSync = true) => {
            if (source === 'local') {
                return runBuildsFromLocal({ actorConfigs: [actorConfig], dryRun, requireEnvVarsInSync });
            }
            return runBuilds({
                actorConfigs: [actorConfig],
                repoUrl: REPO_URL,
                shouldVerifyRepoUrl: true,
                branch: 'feature',
                dryRun,
                versionNumber,
                requireEnvVarsInSync,
            });
        };

        beforeEach(() => {
            actorInfo.versions[0].envVars = [{ name: 'API_KEY', isSecret: true }];
            if (source === 'local') {
                const builder = ApifyBuilder.fromActorConfig(actorConfig);
                vi.spyOn(builder, 'uploadSourceZip').mockResolvedValue(SOURCE_ZIP);
                vi.spyOn(ApifyBuilder, 'fromActorConfig').mockReturnValue(builder);
                vi.spyOn(Utils, 'listRepoFilePaths').mockResolvedValue(['actors/a/.actor/actor.json']);
                vi.spyOn(Utils, 'getGitignoredPaths').mockResolvedValue(new Set());
            }
        });

        it('creates a missing version and checks its returned env vars before building', async () => {
            createVersion.mockImplementation(async (version) => ({
                ...makeCreatedVersion(version),
                envVars: [{ name: 'API_KEY', isSecret: true }],
            }));
            await expect(run()).resolves.toEqual([
                { actorFullName: ACTOR, buildId: 'build-id', actorRawId: 'actor-id', buildNumber: '0.99.1' },
            ]);
            expect(createVersion).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ versionNumber }));
            expect(startBuild).toHaveBeenCalledWith(versionNumber, { useCache: source === 'git' });
            expect(createVersion.mock.invocationCallOrder[0]).toBeLessThan(startBuild.mock.invocationCallOrder[0]);
            expect(updateVersion).not.toHaveBeenCalled();
        });

        it('creates the missing version but does not build if its env vars still differ', async () => {
            await expect(run()).rejects.toThrow(`Env vars of version ${versionNumber} are out of sync`);
            expect(createVersion).toHaveBeenCalledOnce();
            expect(startBuild).not.toHaveBeenCalled();
        });

        it('does not build if version creation fails', async () => {
            createVersion.mockRejectedValue(new Error('Version creation failed'));
            await expect(run()).rejects.toThrow('Version creation failed');
            expect(startBuild).not.toHaveBeenCalled();
        });

        it('rejects an existing version with different env vars without creating or updating it', async () => {
            actorInfo.versions.push({ versionNumber, sourceType: ActorSourceType.GitRepo, gitRepoUrl: REPO_URL });
            await expect(run()).rejects.toThrow('missing API_KEY');
            expect(createVersion).not.toHaveBeenCalled();
            expect(updateVersion).not.toHaveBeenCalled();
            expect(startBuild).not.toHaveBeenCalled();
        });

        it('updates and builds an existing version whose env vars match', async () => {
            actorInfo.versions.push({
                versionNumber,
                sourceType: ActorSourceType.GitRepo,
                gitRepoUrl: REPO_URL,
                envVars: [{ name: 'API_KEY', isSecret: true }],
            });
            await expect(run()).resolves.toHaveLength(1);
            expect(createVersion).not.toHaveBeenCalled();
            expect(updateVersion).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ versionNumber }));
            expect(startBuild).toHaveBeenCalledOnce();
        });

        it('reports the planned creation and passes a dry run when the default has no env vars', async () => {
            actorInfo.versions[0].envVars = [];
            const info = vi.spyOn(logger, 'info');
            await expect(run(true)).resolves.toMatchObject({ dryRun: true });
            expect(info).toHaveBeenCalledWith(expect.stringContaining(`Would create version ${versionNumber}`));
            expect(createVersion).not.toHaveBeenCalled();
            expect(updateVersion).not.toHaveBeenCalled();
            expect(startBuild).not.toHaveBeenCalled();
        });

        it('reports the planned creation and fails a dry run when the default has env vars', async () => {
            const info = vi.spyOn(logger, 'info');
            await expect(run(true)).rejects.toThrow('missing API_KEY');
            expect(info).toHaveBeenCalledWith(expect.stringContaining(`Would create version ${versionNumber}`));
            expect(createVersion).not.toHaveBeenCalled();
            expect(updateVersion).not.toHaveBeenCalled();
            expect(startBuild).not.toHaveBeenCalled();
        });

        it('can build with different env vars when the check is disabled', async () => {
            await expect(run(false, false)).resolves.toHaveLength(1);
            expect(createVersion).toHaveBeenCalledOnce();
            expect(startBuild).toHaveBeenCalledOnce();
        });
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
