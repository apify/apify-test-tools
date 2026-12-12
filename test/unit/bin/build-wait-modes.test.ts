import { afterEach, describe, expect, it, vi } from 'vitest';

import { type ApifyBuilder, waitAndSummarizeBuilds } from '../../../bin/build.js';
import * as BuildProgress from '../../../bin/build-progress.js';
import { waitForUnfinishedBuilds } from '../../../bin/run-tests.js';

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

    it('also checks the cloned commit when it knows which one it must be', async () => {
        const { builder, builders } = fakeBuilder();
        await waitAndSummarizeBuilds([BUILD], builders, 'BUILDS', {
            expectedCommit: { sha: 'abc123', description: 'origin/pr-testing' },
        });
        expect(BuildProgress.waitForDockerBuildToStart).toHaveBeenCalledWith({ id: 'client' }, BUILD, {
            expectedCommit: 'abc123',
            sourceDescription: 'origin/pr-testing',
        });
        expect(builder.waitForBuildToFinish).toHaveBeenCalled();
    });

    it('returns once the Docker builds have started, marking the builds unfinished', async () => {
        const { builder, builders } = fakeBuilder();
        await expect(
            waitAndSummarizeBuilds([BUILD], builders, 'BUILDS', {
                waitUntil: 'docker-build',
                expectedCommit: { sha: 'abc123', description: 'origin/pr-testing' },
            }),
        ).resolves.toStrictEqual([{ ...BUILD, finished: false }]);
        expect(BuildProgress.waitForDockerBuildToStart).toHaveBeenCalled();
        expect(builder.waitForBuildToFinish).not.toHaveBeenCalled();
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
