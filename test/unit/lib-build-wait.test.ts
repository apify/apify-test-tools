import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { BUILD_STATUS_DIR_ENV_VAR } from '../../lib/wait-for-build.js';

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const vitestBin = path.join(projectRoot, 'node_modules/vitest/vitest.mjs');

// A repository whose platform test runs on a build `test` passed on unfinished. The test never calls Apify.
let repoDir: string;
let statusDir: string;

const TEST_FILE = `import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, testActor } from ${JSON.stringify(path.join(projectRoot, 'index.ts'))};

describe('waits', () => {
    // Its 300 ms only start once the build succeeded. The status file is there by then, so the test did wait.
    testActor('owner/a', 'runs once the build succeeded', async ({ expect }) => {
        expect(existsSync(path.join(process.env.${BUILD_STATUS_DIR_ENV_VAR}, 'b1.json'))).toBe(true);
    }, { retry: 0, timeout: 300 });
});
`;

const ACTOR_BUILDS = JSON.stringify([
    { actorFullName: 'owner/a', buildId: 'b1', buildNumber: '0.99.1', testTokenEnvVar: 'TOKEN', finished: false },
]);

const writeStatus = async (status: object) => writeFile(path.join(statusDir, 'b1.json'), JSON.stringify(status));

const runVitest = async () =>
    new Promise<{ code: number | null; output: string }>((resolve) => {
        const child = spawn(process.execPath, [vitestBin, 'run', 'test/platform'], {
            cwd: repoDir,
            env: {
                PATH: process.env.PATH ?? '',
                HOME: os.tmpdir(),
                TOKEN: 'fake-token',
                ACTOR_BUILDS,
                [BUILD_STATUS_DIR_ENV_VAR]: statusDir,
            },
        });
        let output = '';
        child.stdout.on('data', (chunk) => {
            output += chunk;
        });
        child.stderr.on('data', (chunk) => {
            output += chunk;
        });
        child.on('close', (code) => resolve({ code, output }));
    });

describe('lib tests on an unfinished build', () => {
    beforeAll(async () => {
        repoDir = await mkdtemp(path.join(os.tmpdir(), 'apify-lib-wait-'));
        await symlink(path.join(projectRoot, 'node_modules'), path.join(repoDir, 'node_modules'), 'dir');
        await mkdir(path.join(repoDir, 'test/platform'), { recursive: true });
        await writeFile(path.join(repoDir, 'test/platform/waits.test.ts'), TEST_FILE);
    });

    beforeEach(async () => {
        statusDir = await mkdtemp(path.join(os.tmpdir(), 'apify-lib-wait-status-'));
        return async () => rm(statusDir, { recursive: true, force: true });
    });

    afterAll(async () => {
        await rm(repoDir, { recursive: true, force: true });
    });

    it('waits for the build, and starts the test timeout only then', async () => {
        const result = runVitest();
        // Much longer than the test's own timeout
        await new Promise((resolve) => {
            setTimeout(resolve, 2500);
        });
        await writeStatus({ status: 'SUCCEEDED' });
        const { code, output } = await result;
        expect(code, output).toBe(0);
        expect(output).toContain('1 passed');
    }, 60_000);

    it('fails the tests of an Actor whose build failed', async () => {
        await writeStatus({ status: 'FAILED', message: 'its build log is in the output of `test`' });
        const { code, output } = await runVitest();
        expect(code).toBe(1);
        expect(output).toContain('Build 0.99.1 of Actor "owner/a" ended with status FAILED');
    }, 60_000);
});
