import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { validateActorPaths } from '../../../../../bin/utils/config/actor-paths.js';
import { parseConfigFile } from '../../../../../bin/utils/config/parser.js';
import { ExistingDir, RelativeDir } from '../../../../../bin/utils/path/repo-relative.js';
import { groupedConfig } from '../../../../grouped-config.js';

const parseActorPaths = (body: unknown) => validateActorPaths(parseConfigFile(body).actors);

let repoDir: string;
const originalCwd = process.cwd();

beforeAll(async () => {
    repoDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'apify-test-tools-parser-')));
    for (const folder of [
        'actors/shopify',
        'actors/a',
        'actors/b',
        'actors/c',
        'actors/d',
        'bin',
        'test',
        'collide/collide',
    ]) {
        await fs.mkdir(path.join(repoDir, folder), { recursive: true });
    }
    await fs.writeFile(path.join(repoDir, 'package.json'), '{}');
    process.chdir(repoDir);
});

afterAll(async () => {
    process.chdir(originalCwd);
    await fs.rm(repoDir, { recursive: true, force: true });
});

const actor = (fields: Record<string, unknown> = {}) => ({
    folder: 'actors/shopify',
    actorFullName: 'myteam/shopify',
    buildTokenEnvVar: 'APIFY_TOKEN',
    testTokenEnvVar: 'APIFY_TOKEN',
    overrideActorContext: undefined,
    ...fields,
});

describe('config mode', () => {
    it('requires a mode', () => {
        expect(() => parseConfigFile(groupedConfig([actor()], { mode: undefined }))).toThrow(/mode/);
    });

    it('honours an explicit mode', () => {
        expect(parseConfigFile(groupedConfig([actor()])).actors).toHaveLength(1);
    });

    it('rejects an unknown mode', () => {
        expect(() => parseConfigFile(groupedConfig([actor()], { mode: 'flat' }))).toThrow(/mode/);
    });

    it('rejects a config that is not an object', () => {
        expect(() => parseConfigFile('grouped')).toThrow();
    });
});

describe('validateActorPaths', () => {
    it('resolves the repo root and gets rid of trailing slashes', () => {
        const result = validateActorPaths([
            actor({ folder: '.', actorFullName: 'myteam/root' }),
            {
                folder: 'actors/shopify/',
                actorFullName: 'myteam/shopify',
                buildTokenEnvVar: 'APIFY_TOKEN',
                testTokenEnvVar: 'APIFY_TOKEN',
                overrideActorContext: ['packages/'],
            },
        ]);

        expect(result[0].folder).toBeInstanceOf(ExistingDir);
        expect(result[0].folder.path).toBe('.');
        expect(result[1].folder.path).toBe('actors/shopify');
        expect(result[1].overrideActorContext?.[0]).toBeInstanceOf(RelativeDir);
        expect(result[1].overrideActorContext?.[0].path).toBe('packages');
    });

    it.each([
        ['"." and ""', '.', ''],
        ['weird roots', '', './//'],
        ['a trailing slash', 'actors/shopify', 'actors/shopify/'],
    ])('rejects folders that collide once normalized: %s', (_name, first, second) => {
        expect(() =>
            validateActorPaths([
                actor({ folder: first, actorFullName: 'myteam/actor-a' }),
                actor({ folder: second, actorFullName: 'myteam/actor-b' }),
            ]),
        ).toThrow(/Duplicate folder/);
    });

    it('reports the normalized path for a duplicate folder', () => {
        expect(() =>
            validateActorPaths([
                actor({ folder: '.', actorFullName: 'myteam/actor-a' }),
                actor({ folder: './', actorFullName: 'myteam/actor-b' }),
            ]),
        ).toThrow('Duplicate folder "."');
    });

    it('rejects two entries pointing at the same actor', () => {
        expect(() => validateActorPaths([actor({ folder: 'actors/a' }), actor({ folder: 'actors/b' })])).toThrow(
            /Duplicate actor "myteam\/shopify"/,
        );
    });

    it('treats actorFullName case-sensitively — "myteam/A" is not "myteam/a"', () => {
        expect(() =>
            validateActorPaths([
                actor({ folder: 'actors/a', actorFullName: 'myteam/abc' }),
                actor({ folder: 'actors/b', actorFullName: 'myteam/ABC' }),
            ]),
        ).not.toThrow();
    });

    it('reports every collision at once instead of stopping at the first', () => {
        const message = (() => {
            try {
                validateActorPaths([
                    actor({ folder: 'actors/a', actorFullName: 'myteam/actor-a' }),
                    actor({ folder: 'actors/a', actorFullName: 'myteam/actor-b' }),
                    actor({ folder: 'actors/c', actorFullName: 'myteam/actor-c' }),
                    actor({ folder: 'actors/d', actorFullName: 'myteam/actor-c' }),
                ]);
                return '';
            } catch (err) {
                return (err as Error).message;
            }
        })();

        expect(message.split('\n')).toEqual([
            'Duplicate folder "actors/a". Each actor must have a unique folder.',
            'Duplicate actor "myteam/actor-c". Each entry must point at a different actor.',
        ]);
    });

    it('reports both problems for an entry that duplicates a folder and an actor at once', () => {
        expect(() => validateActorPaths([actor(), actor()])).toThrow(/Duplicate folder[\s\S]*Duplicate actor/);
    });

    it('accepts an empty configuration', () => {
        expect(validateActorPaths([])).toEqual([]);
    });
});

describe('Actor token resolution', () => {
    const grouped = (groupFields: Record<string, unknown>, actorFields: Record<string, unknown> = {}) => ({
        mode: 'grouped',
        groups: {
            myteam: {
                buildTokenEnvVar: 'GROUP_TOKEN',
                testTokenEnvVar: 'GROUP_TESTER',
                ...groupFields,
                actors: [{ folder: 'actors/a', actorFullName: 'myteam/a', ...actorFields }],
            },
        },
    });
    const testToken = (body: Record<string, unknown>) => parseConfigFile(body).actors[0].testTokenEnvVar;

    it("takes the group's test token, never the build token", () => {
        expect(testToken(grouped({}))).toBe('GROUP_TESTER');
        expect(testToken(grouped({}, { buildTokenEnvVar: 'FROM_ACTOR' }))).toBe('GROUP_TESTER');
    });

    it("takes an Actor's own test token over the group's", () => {
        expect(testToken(grouped({}, { testTokenEnvVar: 'ACTOR_TESTER' }))).toBe('ACTOR_TESTER');
    });

    it('rejects a group without a test token instead of testing with the build token', () => {
        const { testTokenEnvVar: _, ...body } = grouped({}).groups.myteam;
        expect(() => parseConfigFile({ mode: 'grouped', groups: { myteam: body } })).toThrow(
            /testTokenEnvVar is required\. See the token permissions in the README[^\n]*\n\s+→ at groups\.myteam\.testTokenEnvVar/,
        );
    });
});

describe('parsing and validating Actor paths', () => {
    it('parses config JSON independently of Actor path validation', () => {
        const body = groupedConfig([actor({ folder: 'missing-actor-dir', overrideActorContext: ['../outside'] })]);
        expect(parseConfigFile(body).actors).toEqual([
            {
                actorFullName: 'myteam/shopify',
                folder: 'missing-actor-dir',
                buildTokenEnvVar: 'APIFY_TOKEN',
                testTokenEnvVar: 'APIFY_TOKEN',
                overrideActorContext: ['../outside'],
            },
        ]);
        expect(() => parseActorPaths(body)).toThrow();
    });

    it('validates and normalizes paths after resolving the config', () => {
        const [parsed] = parseActorPaths(groupedConfig([actor({ folder: './bin/', overrideActorContext: ['test/'] })]));
        expect(parsed.folder).toBeInstanceOf(ExistingDir);
        expect(parsed.folder.path).toBe('bin');
        expect(parsed.overrideActorContext?.[0]).toBeInstanceOf(RelativeDir);
        expect(parsed.overrideActorContext?.[0].path).toBe('test');
    });

    it('accepts the repo root as an existing directory', () => {
        expect(parseActorPaths(groupedConfig([actor({ folder: '' })]))[0].folder.path).toBe('.');
    });

    it('reports invalid paths at their config fields', () => {
        expect(() => parseActorPaths(groupedConfig([actor({ folder: 'missing-actor-dir' })]))).toThrow(/\[0\]\.folder/);
        expect(() => parseActorPaths(groupedConfig([actor({ folder: 'package.json' })]))).toThrow(/to be a directory/);
        expect(() =>
            parseActorPaths(groupedConfig([actor({ folder: 'bin', overrideActorContext: ['../outside'] })])),
        ).toThrow(/\[0\]\.overrideActorContext\[0\]/);
    });

    it('loads the Actor settings from a grouped config', () => {
        const parsed = parseActorPaths({
            mode: 'grouped',
            groups: {
                myteam: {
                    actors: [{ folder: 'actors/shopify/', actorFullName: 'myteam/shopify' }],
                    buildTokenEnvVar: 'APIFY_TOKEN',
                    testTokenEnvVar: 'APIFY_TOKEN_TESTER',
                },
            },
        });
        expect(parsed).toHaveLength(1);
        expect(parsed[0].folder).toBeInstanceOf(ExistingDir);
        expect(parsed[0].folder.path).toBe('actors/shopify');
        expect(parsed[0].actorFullName).toBe('myteam/shopify');
        expect(parsed[0].buildTokenEnvVar).toBe('APIFY_TOKEN');
        expect(parsed[0].testTokenEnvVar).toBe('APIFY_TOKEN_TESTER');
        expect(parsed[0].overrideActorContext).toBeUndefined();
    });

    it('surfaces cross-entry violations from verifyConfiguration', () => {
        expect(() =>
            parseActorPaths(
                groupedConfig([
                    actor({ actorFullName: 'myteam/actor-a', folder: 'collide/collide' }),
                    actor({ actorFullName: 'myteam/actor-b', folder: 'collide/collide' }),
                ]),
            ),
        ).toThrow(/Duplicate folder/);
    });

    it('rejects folders that collide after resolving dot segments', () => {
        expect(() =>
            parseActorPaths(
                groupedConfig([
                    actor({ actorFullName: 'myteam/actor-a', folder: 'bin/../test' }),
                    actor({ actorFullName: 'myteam/actor-b', folder: 'test' }),
                ]),
            ),
        ).toThrow('Duplicate folder "test"');
    });
});

describe('repository settings', () => {
    it('defaults platformTestsGlob to test/platform/**', () => {
        expect(parseConfigFile(groupedConfig([actor()])).platformTestsGlob).toBe('test/platform/**');
    });

    it('reads platformTestsGlob next to the Actor entries', () => {
        const { actors, platformTestsGlob } = parseConfigFile(
            groupedConfig([actor()], { platformTestsGlob: 'e2e/**' }),
        );
        expect(platformTestsGlob).toBe('e2e/**');
        expect(actors).toHaveLength(1);
    });

    it.each(['', ['test/**']])('rejects an invalid platformTestsGlob (%j)', (platformTestsGlob) => {
        expect(() => parseConfigFile(groupedConfig([actor()], { platformTestsGlob }))).toThrow(/platformTestsGlob/);
    });
});
