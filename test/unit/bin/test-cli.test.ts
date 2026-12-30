import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { groupedConfig } from '../../grouped-config.js';

const projectRoot = fileURLToPath(new URL('../../../', import.meta.url));

const cliPath = inject('cliPath');
let repoDir: string;

// Only what node needs, so the outer vitest's own variables don't reach the inner one. The fixture's tests never call
// Apify, so any token does.
const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: os.tmpdir(),
    APIFY_TOKEN_OWNER: 'fake-token',
};

const CONFIG = JSON.stringify(
    groupedConfig([
        { folder: 'actors/a', actorFullName: 'owner/a', buildTokenEnvVar: 'APIFY_TOKEN_OWNER' },
        { folder: 'actors/p', actorFullName: 'partner/p', buildTokenEnvVar: 'APIFY_TOKEN_PARTNER' },
    ]),
);

const run = (args: string[], input = '', cwd = repoDir) =>
    spawnSync(cliPath, args, { cwd, encoding: 'utf8', input, env, stdio: ['pipe', 'pipe', 'pipe'] });

// As `build` prints it. `test` leaves out its raw ID, the lib matches the tests by full name.
const build = { buildId: 'b1', actorRawId: 'raw1', buildNumber: '0.99.1', actorFullName: 'owner/a' };

// A consumer repository with the vitest it installed: one passing test that started a run, one failing
describe('test CLI', () => {
    beforeAll(async () => {
        repoDir = await mkdtemp(path.join(os.tmpdir(), 'apify-test-cli-'));
        await symlink(path.join(projectRoot, 'node_modules'), path.join(repoDir, 'node_modules'), 'dir');
        await mkdir(path.join(repoDir, 'test/platform'), { recursive: true });
        await mkdir(path.join(repoDir, 'actors/a'), { recursive: true });
        await mkdir(path.join(repoDir, 'actors/p'), { recursive: true });
        // Platform tests on the lib from this checkout, kept out of test/platform so the counts above stay the same.
        // None of them reaches the API.
        await mkdir(path.join(repoDir, 'test/lib'), { recursive: true });
        await writeFile(
            path.join(repoDir, 'test/lib/tokens.test.ts'),
            `import { describe, testActor } from ${JSON.stringify(path.join(projectRoot, 'index.ts'))};

describe('tokens', () => {
    testActor('owner/a', 'gets the client of its token', async ({ expect, apifyClient }) => {
        expect(apifyClient.token).toBe('fake-token');
    }, { retry: 0 });
    testActor('stranger/x', 'has no token', async () => {}, { retry: 0 });
    testActor('partner/p', 'has its token unset', async () => {}, { retry: 0 });
});
`,
        );
        await writeFile(path.join(repoDir, 'apify-test-tools.config.json'), CONFIG);
        await writeFile(
            path.join(repoDir, 'test/platform/a.test.ts'),
            `import { expect, test } from 'vitest';

test('owner/a: works', ({ task }) => {
    console.log('ENV', process.env.ACTOR_BUILDS ?? '-');
    Object.assign(task.meta, { runId: 'run1', runLink: 'https://console.apify.com/view/runs/run1', actorFullName: 'owner/a' });
});

test('owner/a: fails', () => {
    expect(1).toBe(2);
});
`,
        );

        // A compiled copy of the tests, which the filter test/platform/ matches too, and which must not run
        await mkdir(path.join(repoDir, 'dist/test/platform'), { recursive: true });
        await writeFile(
            path.join(repoDir, 'dist/test/platform/a.test.js'),
            `import { test } from 'vitest';\n\ntest('owner/a: compiled copy', () => {});\n`,
        );
        // The real lib, by path: a test naming its Actor by raw ID fails its file instead of being skipped
        await mkdir(path.join(repoDir, 'test/raw-id'), { recursive: true });
        await writeFile(
            path.join(repoDir, 'test/raw-id/raw-id.test.ts'),
            `import { describe, testActor } from ${JSON.stringify(path.join(projectRoot, 'index.ts'))};\n\n` +
                `describe('raw ID', () => {\n` +
                `    testActor('rawIdOfOwnerA0000', 'by raw ID', async () => {});\n` +
                `});\n`,
        );
        await mkdir(path.join(repoDir, 'test/skipped'), { recursive: true });
        await writeFile(
            path.join(repoDir, 'test/skipped/skipped.test.ts'),
            `import { test } from 'vitest';\n\ntest.skip('owner/a: skipped', () => {});\n`,
        );

        for (const folder of ['with-pr', 'without-pr']) {
            await mkdir(path.join(repoDir, 'test/glob', folder), { recursive: true });
            await writeFile(
                path.join(repoDir, 'test/glob', folder, `${folder}.test.ts`),
                `import { test } from 'vitest';\n\ntest('owner/a: ${folder}', () => {});\n`,
            );
        }
    });

    afterAll(async () => {
        if (repoDir) await rm(repoDir, { recursive: true, force: true });
    });

    it('tests the builds on stdin, printing the report on stdout and the vitest output on stderr', () => {
        const result = run(
            ['--log-level', 'debug', 'test', '--reporter', 'dot', '--reporter', 'verbose'],
            JSON.stringify([build]),
        );
        expect(result.status).toBe(1);
        // Passed on to the lib as ACTOR_BUILDS, the fields in the order test reads them, with the env var of the token
        // the config names for the Actor's tests
        const { actorFullName, buildId, buildNumber } = build;
        const actorBuild = { actorFullName, buildId, buildNumber, testTokenEnvVar: 'APIFY_TOKEN_OWNER' };
        expect(result.stderr).toContain(`ENV ${JSON.stringify([actorBuild])}`);
        expect(result.stderr).toContain('Testing 1 Actor(s): owner/a (0.99.1, APIFY_TOKEN_OWNER)');
        expect(result.stderr).toContain('1) owner/a: works ... https://console.apify.com/view/runs/run1');
        // Vitest's own output still comes through, without the note about the temporary JSON report
        expect(result.stderr).toContain('Test Files');
        expect(result.stderr).not.toContain('JSON report written to');
        expect(result.stderr).toMatch(
            /Running vitest: \S+ run \S+\/test\/platform\/ --reporter=default --reporter=json --reporter=dot --reporter=verbose .* --exclude=\*\*\/dist\/\*\*/,
        );
        expect(JSON.parse(result.stdout)).toMatchObject({
            kind: 'test-report',
            version: 2,
            success: false,
            summary: { total: 2, passed: 1, failed: 1, skipped: 0 },
            tests: [
                { name: 'owner/a: works', file: 'test/platform/a.test.ts', status: 'passed', run: { runId: 'run1' } },
                { name: 'owner/a: fails', status: 'failed', failureMessages: [expect.stringContaining('expected 1')] },
            ],
            errors: [],
        });
    });

    it('runs only the test files that --test-files-glob matches from the repo root', () => {
        const other = { actorFullName: 'owner/other' };
        const result = run(
            ['test', '--test-files-glob', 'test/glob/{with-pr,other}/**'],
            JSON.stringify([build, other]),
        );
        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toContain('Running the 1 file(s) that match --test-files-glob');
        expect(result.stderr).toContain('[owner/other]: None of its tests ran');
        expect(result.stderr).not.toContain('[owner/a]: None of its tests ran');
        expect(JSON.parse(result.stdout)).toMatchObject({
            success: true,
            summary: { total: 1, passed: 1 },
            tests: [{ name: 'owner/a: with-pr', file: 'test/glob/with-pr/with-pr.test.ts' }],
        });
    });

    it('fails when --test-files-glob matches no file instead of running every test', () => {
        // Relative to test/platform instead of the repo root
        const result = run(['test', '--test-files-glob', 'hourly'], JSON.stringify([build]));
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('No files match --test-files-glob "hourly"');
        expect(result.stdout).toBe('');
    });

    it('fails the file of a test that names its Actor by raw ID instead of skipping the test', () => {
        const result = run(['test', '--test-files-glob', 'test/raw-id/**'], JSON.stringify([build]));
        expect(result.status).toBe(1);
        expect(JSON.parse(result.stdout)).toMatchObject({
            success: false,
            errors: [
                expect.stringContaining('names its Actor "rawIdOfOwnerA0000", which is not a full name'),
                expect.stringContaining('No test ran'),
            ],
        });
    });

    it('fails when no test ran although Actors were given, instead of passing having tested nothing', () => {
        const result = run(['test', '--test-files-glob', 'test/skipped/**'], JSON.stringify([build]));
        expect(result.status).toBe(1);
        expect(JSON.parse(result.stdout)).toMatchObject({
            success: false,
            summary: { total: 1, skipped: 1 },
            errors: [expect.stringContaining('No test ran, although 1 Actor(s) were given')],
        });
    });

    it('rejects test paths given as arguments instead of running every test', () => {
        const result = run(['test', 'test/platform/core'], JSON.stringify([build]));
        expect(result.status).toBe(1);
        // The help that comes with it shows --test-files-glob
        expect(result.stderr).toContain('Unknown argument: test/platform/core');
        expect(result.stderr).toContain('--test-files-glob');
        expect(result.stdout).toBe('');
    });

    // A flag a later version renamed or removed must not be ignored without a word
    it('rejects an unknown flag instead of ignoring it', () => {
        const result = run(['test', '--folder', 'test/platform'], JSON.stringify([build]));
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('Unknown argument: folder');
        expect(result.stdout).toBe('');
    });

    it("fails only the tests of the Actors without a token, the lib runs the others with their Actor's token", () => {
        // Config entries exercise default builds here; the report test above covers explicit builds.
        const targets = [{ actorFullName: 'owner/a' }, { actorFullName: 'stranger/x' }, { actorFullName: 'partner/p' }];
        const result = run(['test', '--test-files-glob', 'test/lib/**'], JSON.stringify(targets));
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('APIFY_TOKEN_PARTNER is not set, so the tests of partner/p will fail.');
        expect(result.stderr).toContain(
            'Actor stranger/x is not in apify-test-tools.config.json, so its tests will fail.',
        );
        expect(result.stderr).toContain('owner/a (default build, APIFY_TOKEN_OWNER)');
        const report = JSON.parse(result.stdout);
        expect(report).toMatchObject({ summary: { total: 3, passed: 1, failed: 2, skipped: 0 } });
        const failures = Object.fromEntries(
            report.tests.map(({ name, failureMessages }: { name: string; failureMessages: string[] }) => [
                name,
                failureMessages.join('\n'),
            ]),
        );
        expect(failures['tokens owner/a: gets the client of its token']).toBe('');
        expect(failures['tokens stranger/x: has no token']).toContain(
            'ACTOR_BUILDS names no testTokenEnvVar for Actor "stranger/x"',
        );
        expect(failures['tokens partner/p: has its token unset']).toContain(
            'APIFY_TOKEN_PARTNER is not set. The tests of Actor "partner/p" need it.',
        );
    });

    it('fails on empty stdin instead of testing nothing', () => {
        const result = run(['test']);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('Expected the Actors to test as JSON on stdin, got nothing');
        expect(result.stdout).toBe('');
    });

    it('fails clearly where vitest is not installed', async () => {
        const emptyDir = await mkdtemp(path.join(os.tmpdir(), 'apify-test-cli-empty-'));
        try {
            const result = run(['test'], '[]', emptyDir);
            expect(result.status).toBe(1);
            expect(result.stderr).toContain('vitest is not installed');
        } finally {
            await rm(emptyDir, { recursive: true, force: true });
        }
    });
});
