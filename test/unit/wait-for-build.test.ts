import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { ApifyClient } from 'apify-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as Utils from '../../lib/utils.js';
import { BUILD_STATUS_DIR_ENV_VAR, createBuildWaiter, waitForBuild, withTimeout } from '../../lib/wait-for-build.js';

// Never settles
const never = new Promise<never>((_resolve) => {
    void _resolve;
});

const BUILD = { actorFullName: 'owner/a', buildId: 'b1', buildNumber: '0.99.1' };

const fakeClient = (status: string | undefined) => {
    const waitForFinish = vi.fn(async () => (status ? { status } : undefined));
    const client = { build: vi.fn(() => ({ waitForFinish })) } as unknown as ApifyClient;
    return { client, waitForFinish };
};

let statusDir: string;
beforeEach(async () => {
    statusDir = await mkdtemp(path.join(os.tmpdir(), 'build-status-'));
});
afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await rm(statusDir, { recursive: true, force: true });
});

describe('waitForBuild with the status folder of `test`', () => {
    const env = () => ({ [BUILD_STATUS_DIR_ENV_VAR]: statusDir });

    it('waits for the status file, without asking the platform', async () => {
        const { client } = fakeClient('FAILED');
        // The file shows up on the second look
        const sleep = vi.spyOn(Utils, 'sleep').mockImplementationOnce(async () => {
            await writeFile(path.join(statusDir, 'b1.json'), JSON.stringify({ status: 'SUCCEEDED' }));
        });
        await expect(waitForBuild(BUILD, () => client, env())).resolves.toBeUndefined();
        expect(sleep).toHaveBeenCalledTimes(1);
        expect(client.build).not.toHaveBeenCalled();
    });

    it('fails with the status and the reason `test` gives', async () => {
        await writeFile(
            path.join(statusDir, 'b1.json'),
            JSON.stringify({ status: 'FAILED', message: 'its build log is in the output of `test`' }),
        );
        await expect(waitForBuild(BUILD, () => fakeClient('SUCCEEDED').client, env())).rejects.toThrow(
            'Build 0.99.1 of Actor "owner/a" ended with status FAILED, so its tests can\'t run: its build log is in ' +
                'the output of `test`',
        );
    });

    it('gives up once the wait is over', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.spyOn(Utils, 'sleep').mockImplementation(async () => {
            vi.setSystemTime(Date.now() + 61 * 60 * 1000);
        });
        await expect(waitForBuild(BUILD, () => fakeClient('SUCCEEDED').client, env())).rejects.toThrow(
            'ended with status TIMED-OUT',
        );
    });
});

describe('waitForBuild without `test`', () => {
    it('asks the platform with the test token', async () => {
        const { client, waitForFinish } = fakeClient('SUCCEEDED');
        await expect(waitForBuild(BUILD, () => client, {})).resolves.toBeUndefined();
        expect(client.build).toHaveBeenCalledWith('b1');
        expect(waitForFinish).toHaveBeenCalledWith({ waitSecs: 3600 });
    });

    it('fails unless the build succeeded', async () => {
        await expect(waitForBuild(BUILD, () => fakeClient('TIMED-OUT').client, {})).rejects.toThrow(
            'ended with status TIMED-OUT',
        );
        await expect(waitForBuild(BUILD, () => fakeClient(undefined).client, {})).rejects.toThrow(
            'ended with status NOT-FOUND',
        );
    });
});

describe('createBuildWaiter', () => {
    it('waits once per Actor, for all its tests and their retries, and fails each of them alike', async () => {
        vi.stubEnv(BUILD_STATUS_DIR_ENV_VAR, '');
        const { client, waitForFinish } = fakeClient('FAILED');
        const getClient = vi.fn(() => client);
        const waitFor = createBuildWaiter(getClient);
        const results = await Promise.allSettled([waitFor(BUILD), waitFor(BUILD), waitFor(BUILD)]);
        expect(results.map(({ status }) => status)).toStrictEqual(['rejected', 'rejected', 'rejected']);
        expect(waitForFinish).toHaveBeenCalledTimes(1);
        vi.unstubAllEnvs();
    });
});

describe('withTimeout', () => {
    it('passes the result through in time', async () => {
        await expect(withTimeout(Promise.resolve('done'), 1000)).resolves.toBe('done');
    });

    it('fails like a Vitest timeout when it takes too long', async () => {
        await expect(withTimeout(never, 10)).rejects.toThrow('Test timed out in 10ms.');
    });

    it('has no limit with zero', async () => {
        vi.useFakeTimers();
        const result = withTimeout(Promise.resolve('done'), 0);
        await expect(result).resolves.toBe('done');
    });
});
