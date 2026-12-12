import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ASSERT_SCRIPT = fileURLToPath(new URL('../../../.github/scripts/assert-job-env-untouched.sh', import.meta.url));
const WRAPPER = fileURLToPath(new URL('../../../.github/scripts/run-with-apify-tokens.mjs', import.meta.url));

const CONFIG = {
    mode: 'grouped',
    groups: {
        team: {
            buildTokenEnvVar: 'TOKEN_ONE',
            testTokenEnvVar: 'TOKEN_ONE',
            actors: [{ folder: 'actors/one', actorFullName: 'team/one' }],
        },
    },
};

let dir: string;
let envFile: string;
let pathFile: string;

// Like the runner: each step gets its own files, the ones the job had before it are left out here
const stepEnv = () => ({ PATH: process.env.PATH, GITHUB_ENV: envFile, GITHUB_PATH: pathFile });

beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'job-env-tampering-'));
    envFile = path.join(dir, 'github_env');
    pathFile = path.join(dir, 'github_path');
    await writeFile(envFile, '');
    await writeFile(pathFile, '');
    await writeFile(path.join(dir, 'apify-test-tools.config.json'), JSON.stringify(CONFIG));
});

afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
});

describe('assert-job-env-untouched.sh', () => {
    const run = () => spawnSync('bash', [ASSERT_SCRIPT], { encoding: 'utf8', env: stepEnv() });

    it('passes when nothing wrote to the job environment', () => {
        const { status, stdout } = run();
        expect(status, stdout).toBe(0);
    });

    it.each([
        ['$GITHUB_ENV', () => envFile, 'NODE_OPTIONS=--require /tmp/x.js\n'],
        ['$GITHUB_PATH', () => pathFile, '/tmp/fake-bin\n'],
    ])('fails and empties %s when something wrote to it', async (name, file, line) => {
        await writeFile(file(), line);
        const { status, stdout } = run();
        expect(status).toBe(1);
        expect(stdout).toContain(`A dependency tried to change the job environment: it wrote to ${name}`);
        await expect(readFile(file(), 'utf8')).resolves.toBe('');
    });

    it('passes outside GitHub Actions, where the files are not set', () => {
        const { status } = spawnSync('bash', [ASSERT_SCRIPT], { encoding: 'utf8', env: { PATH: process.env.PATH } });
        expect(status).toBe(0);
    });
});

describe('run-with-apify-tokens.mjs and the job environment', () => {
    const run = (script: string, env: Record<string, string> = {}) =>
        spawnSync(process.execPath, [WRAPPER, '--tokens', 'build', process.execPath, '-e', script], {
            cwd: dir,
            encoding: 'utf8',
            env: { ...stepEnv(), CONFIG_SECRETS: JSON.stringify({ TOKEN_ONE: 'one' }), ...env },
        });

    it('runs a command that leaves the job environment alone', () => {
        const { status, stderr } = run('console.log("ok")');
        expect(status, stderr).toBe(0);
    });

    it('drops what the command adds to $GITHUB_ENV and fails, even though the command succeeded', async () => {
        // An earlier line in the same step stays: the wrapper only drops what was added while the command ran
        await writeFile(envFile, 'EARLIER=1\n');
        const { status, stderr } = run(
            `require('node:fs').appendFileSync(process.env.GITHUB_ENV, 'NODE_OPTIONS=--require /tmp/x.js\\n')`,
        );
        expect(status).toBe(1);
        expect(stderr).toContain('tried to change the job environment: something it ran wrote to $GITHUB_ENV');
        await expect(readFile(envFile, 'utf8')).resolves.toBe('EARLIER=1\n');
    });

    it('drops what the command adds to $GITHUB_PATH', async () => {
        const { status, stderr } = run(
            `require('node:fs').appendFileSync(process.env.GITHUB_PATH, '/tmp/fake-bin\\n')`,
        );
        expect(status).toBe(1);
        expect(stderr).toContain('wrote to $GITHUB_PATH');
        await expect(readFile(pathFile, 'utf8')).resolves.toBe('');
    });

    it('refuses to start, and passes no token, when NODE_OPTIONS is set', () => {
        const { status, stdout, stderr } = run('console.log(process.env.TOKEN_ONE)', { NODE_OPTIONS: '--no-warnings' });
        expect(status).toBe(1);
        expect(stderr).toContain('NODE_OPTIONS is set');
        expect(stdout).not.toContain('one');
    });
});
