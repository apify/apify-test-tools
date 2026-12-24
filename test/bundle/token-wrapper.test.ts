import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const wrapperPath = fileURLToPath(new URL('../../.github/scripts/run-with-apify-tokens.mjs', import.meta.url));
const configFileName = 'apify-test-tools.config.json';

let repoDir: string;

describe('token wrapper bundle', () => {
    beforeAll(async () => {
        repoDir = await mkdtemp(path.join(os.tmpdir(), 'apify-token-wrapper-'));
    });

    afterAll(async () => {
        if (repoDir) await rm(repoDir, { recursive: true, force: true });
    });

    const runWrapper = () =>
        spawnSync(
            process.execPath,
            [wrapperPath, '--tokens', 'build', process.execPath, '-e', 'console.log(JSON.stringify(process.env))'],
            {
                cwd: repoDir,
                env: {
                    PATH: process.env.PATH ?? '',
                    CONFIG_SECRETS: '{}',
                },
                encoding: 'utf8',
            },
        );

    it('does not start the child when config validation fails', async () => {
        await writeFile(path.join(repoDir, configFileName), JSON.stringify({ mode: 'grouped', groups: {} }));

        const { status, stdout, stderr } = runWrapper();
        expect(status).toBe(1);
        expect(stdout).toBe('');
        expect(stderr).toContain('At least one configuration group is required');
        expect(stderr).not.toContain('Cannot read');
    });

    it.each(['', undefined])(
        'rejects an empty or missing token name (%s) before starting the child',
        async (buildTokenEnvVar) => {
            await writeFile(
                path.join(repoDir, configFileName),
                JSON.stringify({
                    mode: 'grouped',
                    groups: {
                        example: {
                            buildTokenEnvVar,
                            testTokenEnvVar: 'TEST_TOKEN',
                            actors: [{ folder: 'actors/one', actorFullName: 'example/one' }],
                        },
                    },
                }),
            );

            const { status, stdout, stderr } = runWrapper();
            expect(status).toBe(1);
            expect(stdout).toBe('');
            expect(stderr).toContain('groups.example.buildTokenEnvVar');
            expect(stderr).not.toContain('Warning:');
            expect(stderr).not.toContain('Cannot read');
        },
    );
});
