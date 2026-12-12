import type * as ApifyClientTypes from 'apify-client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { waitForBuildToClone, waitForBuildToSucceed } from '../../../bin/build-progress.js';
import { logger } from '../../../bin/logger.js';

const BUILD = { actorFullName: 'owner/actor', buildId: 'build-1', buildNumber: '0.99.7' };
const SHA = '489ac08746cec45c880236d51bac85d596a9fdcf';
const CLONED_LOG = `ACTOR: Cloning git@github.com:owner/repo.git\nACTOR: Cloned commit ID: ${SHA}\nACTOR: Cloned branch name: pr-testing\n`;

type Poll = { status: string; log: string };

/** A build client that answers each poll (a `get` and then a `log().get()`) with the next state, the last one repeating. */
const fakeBuildClient = (polls: Poll[], finished?: Partial<ApifyClientTypes.Build> | null) => {
    let index = -1;
    const current = () => polls[Math.max(0, Math.min(index, polls.length - 1))];
    const client = {
        get: vi.fn(async () => {
            index += 1;
            return { status: current().status } as ApifyClientTypes.Build;
        }),
        log: vi.fn(() => ({ get: async () => current()?.log ?? '' })),
        waitForFinish: vi.fn(async () => finished as ApifyClientTypes.Build),
    };
    return client as typeof client & Parameters<typeof waitForBuildToClone>[0];
};

const noSleep = { pollIntervalMs: 0, sleep: async () => undefined };

afterEach(() => {
    vi.restoreAllMocks();
});

describe('waitForBuildToClone', () => {
    it('polls until the log names the cloned commit', async () => {
        const client = fakeBuildClient([
            { status: 'READY', log: '' },
            { status: 'RUNNING', log: 'ACTOR: Cloning git@github.com:owner/repo.git\n' },
            { status: 'RUNNING', log: CLONED_LOG },
        ]);
        await waitForBuildToClone(client, BUILD, { expectedCommit: SHA, ...noSleep });
        expect(client.get).toHaveBeenCalledTimes(3);
    });

    it('accepts a short SHA on either side', async () => {
        const client = fakeBuildClient([{ status: 'RUNNING', log: CLONED_LOG }]);
        await expect(
            waitForBuildToClone(client, BUILD, { expectedCommit: SHA.slice(0, 12), ...noSleep }),
        ).resolves.toBeUndefined();
    });

    it('fails when the build cloned another commit than the branch was at', async () => {
        const client = fakeBuildClient([{ status: 'RUNNING', log: CLONED_LOG }]);
        await expect(
            waitForBuildToClone(client, BUILD, {
                expectedCommit: 'f'.repeat(40),
                sourceDescription: 'origin/pr-testing',
                ...noSleep,
            }),
        ).rejects.toThrow(`built commit ${SHA}, but origin/pr-testing is at ${'f'.repeat(40)}`);
    });

    it('takes any commit without an expected one', async () => {
        const client = fakeBuildClient([{ status: 'RUNNING', log: CLONED_LOG }]);
        await expect(waitForBuildToClone(client, BUILD, noSleep)).resolves.toBeUndefined();
    });

    it('fails, with the log, when the build ends before cloning', async () => {
        const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        const client = fakeBuildClient([
            { status: 'RUNNING', log: '' },
            { status: 'FAILED', log: 'ACTOR: Repository not found' },
        ]);
        await expect(waitForBuildToClone(client, BUILD, { expectedCommit: SHA, ...noSleep })).rejects.toThrow(
            'ended with status FAILED before cloning the source',
        );
        expect(error).toHaveBeenCalledWith(expect.stringContaining('Repository not found'));
    });

    it('passes with a warning when a succeeded build never logged the commit', async () => {
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const client = fakeBuildClient([{ status: 'SUCCEEDED', log: 'a log in another format' }]);
        await expect(waitForBuildToClone(client, BUILD, { expectedCommit: SHA, ...noSleep })).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not be checked'));
    });

    it('fails when the build is gone', async () => {
        const client = fakeBuildClient([{ status: 'RUNNING', log: '' }]);
        client.get.mockResolvedValueOnce(undefined as unknown as ApifyClientTypes.Build);
        await expect(waitForBuildToClone(client, BUILD, noSleep)).rejects.toThrow('no longer exists');
    });
});

describe('waitForBuildToSucceed', () => {
    it('resolves once the build succeeded', async () => {
        const client = fakeBuildClient([], { status: 'SUCCEEDED' });
        await expect(waitForBuildToSucceed(client, BUILD)).resolves.toBeUndefined();
    });

    it('fails, with the log, when the build failed', async () => {
        const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        const client = fakeBuildClient([{ status: 'FAILED', log: 'npm ERR! missing script' }], { status: 'FAILED' });
        await expect(waitForBuildToSucceed(client, BUILD)).rejects.toThrow('ended with status FAILED');
        expect(error).toHaveBeenCalledWith(expect.stringContaining('npm ERR! missing script'));
    });

    it('says the token must read builds when the build is not found', async () => {
        const client = fakeBuildClient([], null);
        await expect(waitForBuildToSucceed(client, BUILD)).rejects.toThrow(
            'The token the tests run with must be able to read the builds',
        );
    });
});
