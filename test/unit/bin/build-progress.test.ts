import type * as ApifyClientTypes from 'apify-client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { waitForBuildToSucceed, waitForDockerBuildToStart } from '../../../bin/build-progress.js';
import { logger } from '../../../bin/logger.js';

const BUILD = { actorFullName: 'owner/actor', buildId: 'build-1', buildNumber: '0.99.7' };
const SHA = '489ac08746cec45c880236d51bac85d596a9fdcf';
// As the platform logs them, see the example in docs/specs/pr-testing-branch.md
const CLONED_LOG =
    'ACTOR: Cloning git@github.com:owner/repo.git\n' +
    `ACTOR: Cloned commit ID: ${SHA}\n` +
    'ACTOR: Cloned branch name: pr-testing\n' +
    'ACTOR: Found input schema at default location INPUT_SCHEMA.json\n';
const DOCKER_LOG = `${CLONED_LOG}ACTOR: Building container image (cache enabled).\n#1 [internal] load build definition\n`;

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
    return client as typeof client & Parameters<typeof waitForDockerBuildToStart>[0];
};

const noSleep = { pollIntervalMs: 0, sleep: async () => undefined };

afterEach(() => {
    vi.restoreAllMocks();
});

describe('waitForDockerBuildToStart', () => {
    it('polls until the Docker build starts, past the clone and the schema checks', async () => {
        const client = fakeBuildClient([
            { status: 'READY', log: '' },
            { status: 'RUNNING', log: 'ACTOR: Cloning git@github.com:owner/repo.git\n' },
            { status: 'RUNNING', log: CLONED_LOG },
            { status: 'RUNNING', log: DOCKER_LOG },
        ]);
        await waitForDockerBuildToStart(client, BUILD, { expectedCommit: SHA, ...noSleep });
        expect(client.get).toHaveBeenCalledTimes(4);
    });

    it('accepts a short SHA on either side', async () => {
        const client = fakeBuildClient([{ status: 'RUNNING', log: DOCKER_LOG }]);
        await expect(
            waitForDockerBuildToStart(client, BUILD, { expectedCommit: SHA.slice(0, 12), ...noSleep }),
        ).resolves.toBeUndefined();
    });

    it('fails as soon as the build cloned another commit than the branch was at', async () => {
        const client = fakeBuildClient([{ status: 'RUNNING', log: CLONED_LOG }]);
        await expect(
            waitForDockerBuildToStart(client, BUILD, {
                expectedCommit: 'f'.repeat(40),
                sourceDescription: 'origin/pr-testing',
                ...noSleep,
            }),
        ).rejects.toThrow(`built commit ${SHA}, but origin/pr-testing is at ${'f'.repeat(40)}`);
        expect(client.get).toHaveBeenCalledTimes(1);
    });

    it('takes any commit without an expected one', async () => {
        const client = fakeBuildClient([{ status: 'RUNNING', log: DOCKER_LOG }]);
        await expect(waitForDockerBuildToStart(client, BUILD, noSleep)).resolves.toBeUndefined();
    });

    it('fails, with the log, when a schema check fails the build before Docker starts', async () => {
        const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        const client = fakeBuildClient([
            { status: 'RUNNING', log: CLONED_LOG },
            {
                status: 'FAILED',
                log: `${CLONED_LOG}ACTOR: Input schema is not valid (Field schema.properties is required)`,
            },
        ]);
        await expect(waitForDockerBuildToStart(client, BUILD, { expectedCommit: SHA, ...noSleep })).rejects.toThrow(
            'ended with status FAILED before its Docker build started',
        );
        expect(error).toHaveBeenCalledWith(expect.stringContaining('Input schema is not valid'));
    });

    it('fails when the build ends before cloning', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        const client = fakeBuildClient([{ status: 'FAILED', log: 'ACTOR: Repository not found' }]);
        await expect(waitForDockerBuildToStart(client, BUILD, noSleep)).rejects.toThrow('ended with status FAILED');
    });

    it('passes with a warning when the Docker build started without the commit in the log', async () => {
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const client = fakeBuildClient([
            { status: 'RUNNING', log: 'ACTOR: Building container image (cache enabled).' },
        ]);
        await expect(
            waitForDockerBuildToStart(client, BUILD, { expectedCommit: SHA, ...noSleep }),
        ).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not be checked'));
    });

    it('passes with warnings when a succeeded build logged neither line', async () => {
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const client = fakeBuildClient([{ status: 'SUCCEEDED', log: 'a log in another format' }]);
        await expect(
            waitForDockerBuildToStart(client, BUILD, { expectedCommit: SHA, ...noSleep }),
        ).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not be checked'));
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('without logging its Docker build'));
    });

    it('fails when the build is gone', async () => {
        const client = fakeBuildClient([{ status: 'RUNNING', log: '' }]);
        client.get.mockResolvedValueOnce(undefined as unknown as ApifyClientTypes.Build);
        await expect(waitForDockerBuildToStart(client, BUILD, noSleep)).rejects.toThrow('no longer exists');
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
