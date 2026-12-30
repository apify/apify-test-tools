import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApifyBuilder, runAndSummarizeBuilds, waitAndSummarizeBuilds } from '../../../bin/build.js';
import * as BuildProgress from '../../../bin/build-progress.js';
import { logger } from '../../../bin/logger.js';
import { waitForUnfinishedBuilds, watchUnfinishedBuilds } from '../../../bin/run-tests.js';
import type { ActorConfig } from '../../../bin/types.js';

vi.mock('../../../bin/build-progress.js', async (importOriginal) => {
    const actual = await importOriginal<typeof BuildProgress>();
    return {
        ...actual,
        waitForDockerBuildToStart: vi.fn(async () => undefined),
        waitForBuildToSucceed: vi.fn(async () => undefined),
    };
});

const ACTOR = 'owner/actor';
const BUILD = { actorFullName: ACTOR, buildId: 'build-1', actorRawId: 'raw-1', buildNumber: '0.99.7' };

const fakeBuilder = () => {
    const builder = {
        buildClient: vi.fn(() => ({ id: 'client' })),
        waitForBuildToFinish: vi.fn(async () => ({})),
    };
    return { builder, builders: new Map([[ACTOR, builder as unknown as ApifyBuilder]]) };
};

afterEach(() => {
    vi.clearAllMocks();
});

describe('waitAndSummarizeBuilds', () => {
    it('waits for the builds to finish by default, without reading the logs', async () => {
        const { builder, builders } = fakeBuilder();
        await expect(waitAndSummarizeBuilds([BUILD], builders, 'BUILDS')).resolves.toStrictEqual([BUILD]);
        expect(builder.waitForBuildToFinish).toHaveBeenCalledWith('build-1');
        expect(BuildProgress.waitForDockerBuildToStart).not.toHaveBeenCalled();
    });

    it('hands each finished build to the check, and fails when that throws', async () => {
        const { builders } = fakeBuilder();
        const onBuilt = vi.fn(() => {
            throw new Error('Wrong commit');
        });
        await expect(waitAndSummarizeBuilds([BUILD], builders, 'BUILDS', { onBuilt })).rejects.toThrow('Wrong commit');
        expect(onBuilt).toHaveBeenCalledWith(BUILD, {});
    });

    it('returns once the Docker builds have started, marking the builds unfinished', async () => {
        const { builder, builders } = fakeBuilder();
        await expect(
            waitAndSummarizeBuilds([BUILD], builders, 'BUILDS', {
                waitUntil: 'docker-build',
                sourceCommit: 'abc123',
            }),
        ).resolves.toStrictEqual([{ ...BUILD, finished: false }]);
        expect(BuildProgress.waitForDockerBuildToStart).toHaveBeenCalledWith({ id: 'client' }, BUILD, {
            sourceCommit: 'abc123',
        });
        expect(builder.waitForBuildToFinish).not.toHaveBeenCalled();
    });
});

describe('runAndSummarizeBuilds', () => {
    const FAILING = 'owner/failing';
    const actorConfigs = [FAILING, ACTOR].map((actorFullName) => ({ actorFullName }) as ActorConfig);

    // The next PR in the queue replaces the shared branch once the command ends, so it must not end before the other
    // build has cloned it. Waiting for that build to finish would keep the queue waiting for nothing.
    it.each(['starting', 'cloning'])('waits only until the other build has cloned when one fails %s', async (stage) => {
        const { builder } = fakeBuilder();
        const fromActorConfig = vi
            .spyOn(ApifyBuilder, 'fromActorConfig')
            .mockReturnValue(builder as unknown as ApifyBuilder);
        let cloned = false;
        vi.mocked(BuildProgress.waitForDockerBuildToStart).mockImplementation(async (_client, { actorFullName }) => {
            if (actorFullName === FAILING) throw new Error('Failed while cloning');
            await new Promise((resolve) => {
                setTimeout(resolve, 20);
            });
            cloned = true;
        });
        try {
            await expect(
                runAndSummarizeBuilds(
                    actorConfigs,
                    'BUILDS',
                    async ({ actorFullName }) => {
                        if (stage === 'starting' && actorFullName === FAILING) throw new Error('Failed while starting');
                        return { ...BUILD, actorFullName };
                    },
                    { waitUntil: 'docker-build' },
                ),
            ).rejects.toThrow(`Failed while ${stage}`);
            expect(cloned).toBe(true);
            expect(builder.waitForBuildToFinish).not.toHaveBeenCalled();
        } finally {
            fromActorConfig.mockRestore();
            vi.mocked(BuildProgress.waitForDockerBuildToStart).mockImplementation(async () => undefined);
        }
    });
});

describe('waitForUnfinishedBuilds', () => {
    const TOKEN_VAR = 'APIFY_TEST_TOKEN';

    it('waits only for the builds marked unfinished, with the test token', async () => {
        await waitForUnfinishedBuilds(
            [
                { ...BUILD, finished: false, testTokenEnvVar: TOKEN_VAR },
                { actorFullName: 'owner/other', buildId: 'build-2', buildNumber: '0.99.3', testTokenEnvVar: TOKEN_VAR },
                { actorFullName: 'owner/default', testTokenEnvVar: TOKEN_VAR },
            ],
            { [TOKEN_VAR]: 'token' },
        );
        expect(BuildProgress.waitForBuildToSucceed).toHaveBeenCalledTimes(1);
        expect(BuildProgress.waitForBuildToSucceed).toHaveBeenCalledWith(expect.anything(), {
            actorFullName: ACTOR,
            buildId: 'build-1',
            buildNumber: '0.99.7',
        });
    });

    it('fails when the Actor has no test token to wait with', async () => {
        await expect(
            waitForUnfinishedBuilds([{ ...BUILD, finished: false, testTokenEnvVar: TOKEN_VAR }], {}),
        ).rejects.toThrow("Can't wait for build 0.99.7 to finish: the Actor has no test token set");
    });

    it('fails when a build does not succeed', async () => {
        vi.mocked(BuildProgress.waitForBuildToSucceed).mockRejectedValueOnce(new Error('ended with status FAILED'));
        await expect(
            waitForUnfinishedBuilds([{ ...BUILD, finished: false, testTokenEnvVar: TOKEN_VAR }], {
                [TOKEN_VAR]: 'token',
            }),
        ).rejects.toThrow('ended with status FAILED');
    });
});

describe('watchUnfinishedBuilds', () => {
    const TOKEN_VAR = 'APIFY_TEST_TOKEN';
    let statusDir: string;
    const readStatus = async (buildId: string) =>
        JSON.parse(await readFile(path.join(statusDir, `${buildId}.json`), 'utf8'));

    beforeEach(async () => {
        statusDir = await mkdtemp(path.join(os.tmpdir(), 'watch-builds-'));
        vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        return async () => rm(statusDir, { recursive: true, force: true });
    });

    it('writes a result for each unfinished build, for the tests waiting on it', async () => {
        vi.mocked(BuildProgress.waitForBuildToSucceed)
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(
                new BuildProgress.BuildDidNotSucceedError('[owner/b]: ended with status FAILED.', 'FAILED'),
            );
        const errors = await watchUnfinishedBuilds(
            [
                { ...BUILD, finished: false, testTokenEnvVar: TOKEN_VAR },
                {
                    actorFullName: 'owner/b',
                    buildId: 'build-2',
                    buildNumber: '0.99.2',
                    finished: false,
                    testTokenEnvVar: TOKEN_VAR,
                },
                { actorFullName: 'owner/done', buildId: 'build-3', buildNumber: '0.99.3', testTokenEnvVar: TOKEN_VAR },
            ],
            statusDir,
            { [TOKEN_VAR]: 'token' },
        );
        expect(errors).toStrictEqual(['[owner/b]: ended with status FAILED.']);
        await expect(readStatus('build-1')).resolves.toStrictEqual({ status: 'SUCCEEDED' });
        await expect(readStatus('build-2')).resolves.toStrictEqual({
            status: 'FAILED',
            message: 'its build log is in the output of `test`',
        });
        // Only the results, no leftover temporary files, and nothing for a build that had finished
        expect((await readdir(statusDir)).sort()).toStrictEqual(['build-1.json', 'build-2.json']);
    });

    it('tells the tests why it could not wait', async () => {
        const errors = await watchUnfinishedBuilds(
            [{ ...BUILD, finished: false, testTokenEnvVar: TOKEN_VAR }],
            statusDir,
            {},
        );
        expect(errors).toHaveLength(1);
        await expect(readStatus('build-1')).resolves.toMatchObject({
            status: 'NOT-FOUND',
            message: expect.stringContaining('the Actor has no test token set'),
        });
    });
});
