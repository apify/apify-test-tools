import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const repoDirs: string[] = [];
let npmDir: string;

beforeAll(async () => {
    npmDir = await mkdtemp(path.join(os.tmpdir(), 'beta-release-npm-'));
    await writeFile(
        path.join(npmDir, 'npm'),
        `#!${process.execPath}
if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(['show', '@apify/test-tools', 'versions', '--json'])) {
    throw new Error('Unexpected npm arguments');
}
process.stdout.write(process.env.NPM_RESPONSE);
process.stderr.write(process.env.NPM_STDERR);
process.exit(Number(process.env.NPM_STATUS));
`,
        { mode: 0o755 },
    );
});

afterAll(async () => {
    for (const dir of repoDirs) await rm(dir, { recursive: true, force: true });
    if (npmDir) await rm(npmDir, { recursive: true, force: true });
});

const runRelease = async (response: unknown, status = 0, output: { stdout?: string; stderr?: string } = {}) => {
    const repoDir = await mkdtemp(path.join(os.tmpdir(), 'beta-release-'));
    repoDirs.push(repoDir);
    const script = path.join(repoDir, '.github/scripts/before-beta-release.js');
    await mkdir(path.dirname(script), { recursive: true });
    await copyFile(new URL('../../../.github/scripts/before-beta-release.js', import.meta.url), script);
    const packagePath = path.join(repoDir, 'package.json');
    await writeFile(packagePath, JSON.stringify({ name: '@apify/test-tools', version: '1.0.1', type: 'module' }));
    const result = spawnSync(process.execPath, [script], {
        encoding: 'utf8',
        env: {
            PATH: npmDir,
            NPM_RESPONSE: output.stdout ?? JSON.stringify(response),
            NPM_STDERR: output.stderr ?? '',
            NPM_STATUS: String(status),
        },
    });
    const { version } = JSON.parse(await readFile(packagePath, 'utf8'));
    return { ...result, version };
};

describe('before-beta-release.js', () => {
    it('starts beta.0 when the scoped package has never been published', async () => {
        const result = await runRelease({ error: { code: 'E404' } }, 1);
        expect(result.status, result.stderr).toBe(0);
        expect(result.version).toBe('1.0.1-beta.0');
    });

    it.each([['1.0.1-beta.2'], [['1.0.0', '1.0.1-beta.2']], [[['1.0.0', '1.0.1-beta.2']]]])(
        'increments an existing beta from npm response %j',
        async (response) => {
            const result = await runRelease(response);
            expect(result.status, result.stderr).toBe(0);
            expect(result.version).toBe('1.0.1-beta.3');
        },
    );

    it.each(['E401', 'E403', 'EAI_AGAIN'])('fails on %s instead of assuming a first publish', async (code) => {
        const result = await runRelease({ error: { code } }, 1);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(code);
        expect(result.version).toBe('1.0.1');
    });

    it('refuses a version that already has a stable release', async () => {
        const result = await runRelease(['1.0.1']);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('A release with version 1.0.1 already exists');
        expect(result.version).toBe('1.0.1');
    });

    it.each(['', 'Service unavailable'])('preserves npm stderr when stdout is invalid JSON: %j', async (stdout) => {
        const stderr = 'npm error code E503: registry unavailable';
        const result = await runRelease(undefined, 1, { stdout, stderr });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(stderr);
        expect(result.stderr).not.toContain('SyntaxError');
        expect(result.version).toBe('1.0.1');
    });
});
