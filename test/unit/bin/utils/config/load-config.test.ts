import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    CONFIG_FILE_NAME,
    loadActorConfig,
    readBaseConfigFile,
    readConfigFile,
    readTestTokenEnvVars,
} from '../../../../../bin/utils/config/load-config.js';
import type { ResolvedActorConfig } from '../../../../../bin/utils/config/structures/base.js';
import { ExistingDir, ExistingFile, RelativeDir, RelativeFile } from '../../../../../bin/utils/path/repo-relative.js';
import { groupedConfig } from '../../../../grouped-config.js';

let repoDir: string;
let originalCwd: string;

beforeEach(async () => {
    originalCwd = process.cwd();
    // `realpath` because macOS hands out a symlinked temp dir, while `process.cwd()` reports the target.
    repoDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'apify-test-tools-config-')));
    process.chdir(repoDir);
    await fs.mkdir('actors/shopify', { recursive: true });
});

afterEach(async () => {
    process.chdir(originalCwd);
    await fs.rm(repoDir, { recursive: true, force: true });
});

const emptyActorSelection = { actors: [], ignore: [] };

const validConfig = (actors: Record<string, unknown>[]) => JSON.stringify(groupedConfig(actors));
const actorJson = (fields: Record<string, unknown> = {}) => JSON.stringify(fields);

const writeFiles = async (files: Record<string, string>) =>
    Promise.all(
        Object.entries(files).map(async ([filePath, contents]) => {
            const absPath = path.join(repoDir, filePath);
            await fs.mkdir(path.dirname(absPath), { recursive: true });
            await fs.writeFile(absPath, contents);
        }),
    );

describe('loadActorConfig', () => {
    const entry = (fields: Partial<ResolvedActorConfig> = {}) => ({
        folder: new ExistingDir(fields.folder ?? 'actors/shopify'),
        actorFullName: fields.actorFullName ?? 'myteam/shopify',
        buildTokenEnvVar: fields.buildTokenEnvVar ?? 'APIFY_TOKEN',
        testTokenEnvVar: fields.testTokenEnvVar ?? fields.buildTokenEnvVar ?? 'APIFY_TOKEN',
        overrideActorContext: fields.overrideActorContext?.map((contextPath) => new RelativeDir(contextPath)),
    });

    const writeActorJson = async (fields: Record<string, unknown> = {}) =>
        writeFiles({ 'actors/shopify/.actor/actor.json': actorJson(fields) });

    it('resolves data coming from actor.json', async () => {
        await writeActorJson({ dockerContextDir: '..' });

        const loaded = loadActorConfig(entry());
        expect(loaded.actorFullName).toBe('myteam/shopify');
        expect(loaded.folder).toBeInstanceOf(ExistingDir);
        expect(loaded.folder.path).toBe('actors/shopify');
        expect(loaded.actorJson.file).toBeInstanceOf(ExistingFile);
        expect(loaded.actorJson.file.path).toBe('actors/shopify/.actor/actor.json');
        expect(loaded.dockerContextDir).toBeInstanceOf(RelativeDir);
        expect(loaded.dockerContextDir.path).toBe('actors/shopify');
        expect(loaded.contextPaths.map((contextPath) => contextPath.path)).toEqual(['actors/shopify']);
    });

    it('defaults dockerContextDir to the actor folder when actor.json does not set it', async () => {
        await writeActorJson();

        expect(loadActorConfig(entry()).dockerContextDir.path).toBe('actors/shopify');
    });

    it.each([
        ['dockerfile', 'Dockerfile'],
        ['readme', 'README.md'],
        ['changelog', 'CHANGELOG.md'],
        ['inputSchema', 'INPUT_SCHEMA.json'],
    ] as const)('follows Apify default locations for %s', async (field, filename) => {
        await writeActorJson();

        expect(loadActorConfig(entry()).actorJson[field]).toBeUndefined();

        await writeFiles({ [`actors/shopify/${filename}`]: '' });
        expect(loadActorConfig(entry()).actorJson[field]?.path).toBe(`actors/shopify/${filename}`);

        await writeFiles({ [`actors/shopify/.actor/${filename}`]: '' });
        expect(loadActorConfig(entry()).actorJson[field]?.path).toBe(`actors/shopify/.actor/${filename}`);

        await writeActorJson({ [field]: '../custom-file' });
        expect(loadActorConfig(entry()).actorJson[field]?.path).toBe('actors/shopify/custom-file');
    });

    it.each([
        ['dockerfile', 'Dockerfile'],
        ['readme', 'rEaDmE.md'],
        ['changelog', 'CHANGELOG.md'],
    ] as const)(
        'matches default %s filenames case insensitively and returns the actual path',
        async (field, filename) => {
            await writeActorJson();
            await writeFiles({
                [`actors/shopify/.actor/${filename.toLowerCase()}`]: '',
                [`actors/shopify/${filename}`]: '',
            });

            expect(loadActorConfig(entry()).actorJson[field]?.path).toBe(
                `actors/shopify/.actor/${filename.toLowerCase()}`,
            );
        },
    );

    it('resolves path fields from actor.json while allowing inline schemas', async () => {
        await writeActorJson({
            readme: '../README.md',
            changelog: '../../CHANGELOG.md',
            dockerfile: '../Dockerfile',
            input: '../INPUT_SCHEMA.json',
            output: { type: 'object' },
            webServerSchema: './openapi.json',
        });

        const { actorJson: actorJsonPaths } = loadActorConfig(entry());
        expect(actorJsonPaths.readme).toBeInstanceOf(RelativeFile);
        expect(actorJsonPaths.readme?.path).toBe('actors/shopify/README.md');
        expect(actorJsonPaths.changelog?.path).toBe('actors/CHANGELOG.md');
        expect(actorJsonPaths.dockerfile?.path).toBe('actors/shopify/Dockerfile');
        expect(actorJsonPaths.inputSchema?.path).toBe('actors/shopify/INPUT_SCHEMA.json');
        expect(actorJsonPaths.outputSchema).toBeUndefined();
        expect(actorJsonPaths.webServerSchema?.path).toBe('actors/shopify/.actor/openapi.json');
    });

    it.each(['input', 'inputSchema'] as const)('does not resolve fallback files for inline %s', async (field) => {
        await writeActorJson({ [field]: {} });
        await writeFiles({
            'actors/shopify/.actor/INPUT_SCHEMA.json': '{}',
            'actors/shopify/INPUT_SCHEMA.json': '{}',
        });

        expect(loadActorConfig(entry()).actorJson.inputSchema).toBeUndefined();
    });

    it('keeps inline input authoritative over the inputSchema alias and fallback files', async () => {
        await writeActorJson({ input: { type: 'object' }, inputSchema: '../legacy-input.json' });
        await writeFiles({
            'actors/shopify/.actor/INPUT_SCHEMA.json': '{}',
            'actors/shopify/INPUT_SCHEMA.json': '{}',
            'actors/shopify/legacy-input.json': '{}',
        });

        expect(loadActorConfig(entry()).actorJson.inputSchema).toBeUndefined();
    });

    it('rejects malformed actor.json path fields', async () => {
        await writeActorJson({ dockerContextDir: 123 });
        expect(() => loadActorConfig(entry())).toThrow(/dockerContextDir/);

        await writeActorJson({ readme: '/outside.md' });
        expect(() => loadActorConfig(entry())).toThrow(/Invalid "readme"/);

        await writeActorJson({ inputSchema: '/outside.json' });
        expect(() => loadActorConfig(entry())).toThrow(/Invalid "inputSchema"/);
    });

    it('resolves default dataset and key-value store schema paths relative to actor.json', async () => {
        await writeActorJson({
            storages: {
                dataset: '../../../schemas/dataset.json',
                keyValueStore: '../schemas/kv.json',
            },
        });
        const { actorJson: paths } = loadActorConfig(entry());
        expect(paths.datasetSchemas?.map((file) => file.path)).toEqual(['schemas/dataset.json']);
        expect(paths.keyValueStoreSchema?.path).toBe('actors/shopify/schemas/kv.json');
    });

    it('resolves every linked dataset alias while allowing inline storage schemas', async () => {
        await writeActorJson({
            storages: {
                datasets: {
                    default: './default.json',
                    products: '../../../schemas/products.json',
                    categories: { actorSpecification: 1, fields: {} },
                },
                keyValueStore: { actorKeyValueStoreSchemaVersion: 1, collections: {} },
            },
        });
        const { actorJson: paths } = loadActorConfig(entry());
        expect(paths.datasetSchemas?.map((file) => file.path)).toEqual([
            'actors/shopify/.actor/default.json',
            'schemas/products.json',
        ]);
        expect(paths.keyValueStoreSchema).toBeUndefined();

        await writeActorJson({ storages: { dataset: { actorSpecification: 1, fields: {} } } });
        expect(loadActorConfig(entry()).actorJson.datasetSchemas).toEqual([]);
    });

    it.each([
        { storages: { dataset: '/outside.json' } },
        { storages: { datasets: { default: '../../../../outside.json' } } },
        { storages: { keyValueStore: '/outside.json' } },
        { storages: { dataset: 123 } },
        { storages: { datasets: { default: 123 } } },
        { storages: { keyValueStore: 123 } },
    ])('rejects malformed storage schema paths: %j', async (fields) => {
        await writeActorJson(fields);
        expect(() => loadActorConfig(entry())).toThrow(/storages/);
    });

    it('resolves dockerContextDir relative to the .actor/ folder, not the actor folder', async () => {
        await writeActorJson({ dockerContextDir: '../../..' });

        expect(loadActorConfig(entry()).dockerContextDir.path).toBe('.');
    });

    it('throws when dockerContextDir resolves outside the repository root', async () => {
        await writeActorJson({ dockerContextDir: '../../../..' });

        expect(() => loadActorConfig(entry())).toThrow(/escapes the repo root/);
    });

    it('throws when actor.json is missing', () => {
        expect(() => loadActorConfig(entry())).toThrow('Cannot read');
    });

    it('resolves contextPaths from overrideActorContext', async () => {
        await writeActorJson({ dockerContextDir: '../../..' });

        expect(
            loadActorConfig(entry({ overrideActorContext: ['actors/shopify', 'packages'] })).contextPaths.map(
                (contextPath) => contextPath.path,
            ),
        ).toEqual(['actors/shopify', 'packages']);
    });

    it('adds the actor own folder automatically when overrideActorContext does not cover it', async () => {
        await writeActorJson();

        expect(
            loadActorConfig(entry({ overrideActorContext: ['code', 'shared'] })).contextPaths.map(
                (contextPath) => contextPath.path,
            ),
        ).toEqual(['code', 'shared', 'actors/shopify']);
    });

    it('allows overrideActorContext with disjoint sibling paths that all reach the actor folder via one entry', async () => {
        await writeActorJson();

        expect(
            loadActorConfig(entry({ overrideActorContext: ['actors/shopify', 'code', 'shared'] })).contextPaths.map(
                (contextPath) => contextPath.path,
            ),
        ).toEqual(['actors/shopify', 'code', 'shared']);
    });

    it('throws when overrideActorContext entries overlap (one is a prefix of another)', async () => {
        await writeActorJson();

        expect(() => loadActorConfig(entry({ overrideActorContext: ['actors/shopify', 'actors'] }))).toThrow(/overlap/);
    });

    it('throws when overrideActorContext contains the repo root alongside another entry', async () => {
        await writeActorJson();

        expect(() => loadActorConfig(entry({ overrideActorContext: ['', 'actors/shopify'] }))).toThrow(/overlap/);
    });
});

describe('readConfigFile', () => {
    // Golden output massaging the whole config reading process
    it("carries the parser's normalization through to ActorConfig[]", async () => {
        await writeFiles({
            [CONFIG_FILE_NAME]: validConfig([
                { folder: '.', actorFullName: 'apify/root', buildTokenEnvVar: 'APIFY_TOKEN_APIFY' },
                {
                    folder: 'actors/shopify/',
                    actorFullName: 'myteam/shopify',
                    buildTokenEnvVar: 'APIFY_TOKEN',
                    overrideActorContext: ['actors/shopify/', 'packages/'],
                },
            ]),
            '.actor/actor.json': actorJson({}),
            'actors/shopify/.actor/actor.json': actorJson({}),
        });

        const { actorConfigs: actors, platformTestsGlob } = await readConfigFile(emptyActorSelection);
        expect(platformTestsGlob).toBe('test/platform/**');
        expect(
            actors.map(({ actorFullName, folder, buildTokenEnvVar, dockerContextDir, contextPaths }) => ({
                actorFullName,
                folder: folder.path,
                buildTokenEnvVar,
                dockerContextDir: dockerContextDir.path,
                contextPaths: contextPaths.map((contextPath) => contextPath.path),
            })),
        ).toEqual([
            {
                actorFullName: 'apify/root',
                folder: '.',
                buildTokenEnvVar: 'APIFY_TOKEN_APIFY',
                dockerContextDir: '.',
                contextPaths: ['.'],
            },
            {
                actorFullName: 'myteam/shopify',
                folder: 'actors/shopify',
                buildTokenEnvVar: 'APIFY_TOKEN',
                dockerContextDir: 'actors/shopify',
                contextPaths: ['actors/shopify', 'packages'],
            },
        ]);
        expect(actors.every((actor) => actor.folder instanceof ExistingDir)).toBe(true);
        expect(actors.every((actor) => actor.dockerContextDir instanceof RelativeDir)).toBe(true);
        expect(actors.every((actor) => actor.actorJson.file instanceof ExistingFile)).toBe(true);
    });

    it('throws when config file is missing', async () => {
        await expect(readConfigFile(emptyActorSelection)).rejects.toThrow('not found');
    });

    it('throws when config file contains invalid JSON', async () => {
        await writeFiles({ [CONFIG_FILE_NAME]: '{bad json' });
        await expect(readConfigFile(emptyActorSelection)).rejects.toThrow('invalid JSON');
    });

    it('throws when the config file is not a JSON object', async () => {
        await writeFiles({ [CONFIG_FILE_NAME]: JSON.stringify([{ folder: 'actors/shopify' }]) });
        await expect(readConfigFile(emptyActorSelection)).rejects.toThrow('must be a JSON object with a "mode"');
    });

    it('surfaces a schema failure from the parser', async () => {
        await writeFiles({ [CONFIG_FILE_NAME]: JSON.stringify({ mode: 'grouped', notGroups: {} }) });
        await expect(readConfigFile(emptyActorSelection)).rejects.toThrow(/at groups/);
    });
});

describe('readBaseConfigFile', () => {
    it('validates repository settings when only Actor tokens are needed', async () => {
        await writeFiles({
            [CONFIG_FILE_NAME]: JSON.stringify(
                groupedConfig([{ folder: 'missing-actor-dir', actorFullName: 'myteam/shopify' }], {
                    platformTestsGlob: '',
                }),
            ),
        });

        await expect(readTestTokenEnvVars()).rejects.toThrow(/at platformTestsGlob/);
        await expect(readConfigFile(emptyActorSelection)).rejects.toThrow(/at platformTestsGlob/);
    });

    it('returns non-file settings without checking Actor paths or reading actor.json', async () => {
        await writeFiles({
            [CONFIG_FILE_NAME]: validConfig([
                {
                    folder: 'missing-actor-dir',
                    actorFullName: 'myteam/shopify',
                    buildTokenEnvVar: 'APIFY_TOKEN',
                    overrideActorContext: ['../outside'],
                },
            ]),
        });

        await expect(readBaseConfigFile()).resolves.toEqual([
            { actorFullName: 'myteam/shopify', buildTokenEnvVar: 'APIFY_TOKEN', testTokenEnvVar: 'APIFY_TOKEN' },
        ]);
        await expect(readConfigFile(emptyActorSelection)).rejects.toThrow();
    });
});
