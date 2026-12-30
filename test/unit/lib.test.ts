import type * as NodeFs from 'node:fs';
import { readFileSync } from 'node:fs';

import type { Actor, ActorClient, ActorRun, RunClient } from 'apify-client';
import { ApifyClient } from 'apify-client';
import type { TestContext } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type ActorBuild, findPrBuildNumber, getAffectedActors } from '../../index.js';
import { DEFAULT_TEST_ACTOR_TIMEOUT_SECS } from '../../lib/consts.js';
import { _private } from '../../lib/lib.js';
import * as UtilsModule from '../../lib/utils.js';

vi.mock('node:fs', async (importOriginal) => ({
    ...(await importOriginal<typeof NodeFs>()),
    readFileSync: vi.fn(),
}));

const { createTestRunners } = _private;

describe('getAffectedActors()', () => {
    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it.each([undefined, ''])('returns an empty list for ACTOR_BUILDS=%j', (value) => {
        vi.stubEnv('ACTOR_BUILDS', value);
        expect(getAffectedActors()).toEqual([]);
    });

    it('reads default and explicit builds in CLI order', () => {
        const builds: ActorBuild[] = [
            { actorFullName: 'owner/default' },
            { actorFullName: 'owner/pr', buildId: 'abc', buildNumber: '1.2.3', testTokenEnvVar: 'TEST_TOKEN' },
        ];
        vi.stubEnv('ACTOR_BUILDS', JSON.stringify(builds));
        expect(getAffectedActors()).toEqual(builds);
    });

    it.each([
        '{',
        '{}',
        '[{}]',
        '[null]',
        '[{"actorFullName":false}]',
        '[{"actorFullName":"missing-owner"}]',
        '[{"actorFullName":"owner/default","buildId":42}]',
        '[{"actorFullName":"owner/default","buildNumber":42}]',
        '[{"actorFullName":"owner/default","testTokenEnvVar":false}]',
    ])('rejects invalid build lists (%s)', (value) => {
        vi.stubEnv('ACTOR_BUILDS', value);
        expect(getAffectedActors).toThrow('Failed to parse actor builds');
    });
});

describe('findPrBuildNumber()', () => {
    const readFileSyncMock = vi.mocked(readFileSync);

    beforeEach(() => {
        vi.stubEnv('ACTOR_BUILDS', JSON.stringify([{ actorFullName: 'owner/hub', buildNumber: '0.99.9' }]));
        // As the PR workflow stores them: what `build` prints, with default builds as the name alone
        readFileSyncMock.mockReturnValue(
            JSON.stringify([
                { actorFullName: 'owner/spoke', buildId: 'abc', actorRawId: 'raw', buildNumber: '0.99.3' },
                { actorFullName: 'owner/default' },
            ]),
        );
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        readFileSyncMock.mockReset();
    });

    it('finds the stored build of an Actor that ACTOR_BUILDS does not list', () => {
        expect(findPrBuildNumber('owner/spoke')).toBe('0.99.3');
        expect(readFileSyncMock).toHaveBeenCalledExactlyOnceWith('pr-builds.json', 'utf8');
    });

    it('prefers the build in ACTOR_BUILDS', () => {
        vi.stubEnv('ACTOR_BUILDS', JSON.stringify([{ actorFullName: 'owner/spoke', buildNumber: '0.99.4' }]));
        expect(findPrBuildNumber('owner/spoke')).toBe('0.99.4');
    });

    it('returns undefined for an Actor that ACTOR_BUILDS lists on its default build', () => {
        vi.stubEnv('ACTOR_BUILDS', JSON.stringify([{ actorFullName: 'owner/spoke' }]));
        expect(findPrBuildNumber('owner/spoke')).toBeUndefined();
    });

    it.each(['owner/default', 'owner/unknown'])('returns undefined without a stored build number (%s)', (name) => {
        expect(findPrBuildNumber(name)).toBeUndefined();
    });

    it('warns and returns undefined when the stored builds cannot be read', () => {
        const warn = vi.spyOn(console, 'warn').mockReturnValue(undefined);
        readFileSyncMock.mockImplementation(() => {
            throw new Error('ENOENT');
        });
        expect(findPrBuildNumber('owner/spoke')).toBeUndefined();
        expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Could not read pr-builds.json'));
        warn.mockRestore();
    });

    it.each(['{', '{}', '[{"buildNumber":"0.99.3"}]'])('rejects invalid stored builds (%s)', (value) => {
        readFileSyncMock.mockReturnValue(value);
        expect(() => findPrBuildNumber('owner/spoke')).toThrow('Failed to parse pr-builds.json');
    });
});

describe('createTestRunners()', () => {
    const actorCallMock = vi.fn(async () => Promise.resolve({ id: 'fake-run-id' } as ActorRun));
    const testContext = { task: { meta: {} }, annotate: vi.fn() as TestContext['annotate'] } as TestContext;

    const runUpdateMock = vi.fn(async () => Promise.resolve({ id: 'fake-run-id' } as ActorRun));

    vi.spyOn(UtilsModule, 'sleep').mockResolvedValue(undefined);

    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(ApifyClient.prototype, 'run').mockReturnValue({
            update: runUpdateMock as RunClient['update'],
        } as RunClient);
    });

    describe('runTask', () => {
        const mockTaskRun = (buildNumber?: string) => {
            const client = new ApifyClient({ token: 'fake-token' });
            const actor = client.actor('owner/actor');
            const task = client.task('task-id');
            vi.spyOn(client, 'actor').mockReturnValue(actor);
            vi.spyOn(client, 'task').mockReturnValue(task);
            vi.spyOn(actor, 'get');
            vi.mocked(actor.get, { partial: true }).mockResolvedValue({ id: 'actor-id' });
            vi.spyOn(task, 'get');
            const getTask = vi.mocked(task.get, { partial: true });
            getTask.mockResolvedValue({
                actId: 'actor-id',
                options: { build: 'saved', timeoutSecs: 60 },
                input: { filters: { old: true }, limit: 10 },
            });
            vi.spyOn(task, 'call');
            const callTask = vi.mocked(task.call, { partial: true });
            callTask.mockResolvedValue({ id: 'task-run-id' });
            const resolveActor = vi.fn(async () => ({
                actorId: 'owner/actor',
                build: { actorFullName: 'owner/actor', buildNumber, buildId: 'schema-build-id' },
            }));
            const { runTask } = createTestRunners(client, testContext, resolveActor);
            return { client, getTask, callTask, runTask, resolveActor };
        };

        it('pins the test build and forwards only the supplied input keys', async () => {
            const { client, callTask, runTask } = mockTaskRun('1.2.3');
            const options = { memory: 512, build: 'wrong' };
            await runTask('task-id', { input: { filters: { replacement: true } }, options });
            expect(client.task).toHaveBeenCalledWith('task-id');
            expect(callTask).toHaveBeenCalledWith(
                { filters: { replacement: true } },
                { timeout: 60, memory: 512, build: '1.2.3' },
            );
            expect(runUpdateMock).toHaveBeenCalledOnce();
            expect(testContext.annotate).toHaveBeenCalledWith(expect.stringContaining('task-run-id'), 'run_link');
            expect(UtilsModule.sleep).toHaveBeenCalledOnce();
        });

        it('keeps the saved build and input when no build number or input is supplied', async () => {
            const { client, callTask, runTask } = mockTaskRun();
            const build = vi.spyOn(client, 'build');
            await runTask('task-id');
            expect(build).not.toHaveBeenCalled();
            expect(callTask).toHaveBeenCalledWith(undefined, { timeout: 60, build: undefined });
        });

        it('refuses to start a Task for another Actor', async () => {
            const { getTask, callTask, runTask } = mockTaskRun();
            getTask.mockResolvedValue({ actId: 'other' });
            await expect(runTask('task-id')).rejects.toThrow('belongs to Actor "other"');
            expect(callTask).not.toHaveBeenCalled();
        });

        it('reports an inaccessible Task before attempting to start it', async () => {
            const { getTask, callTask, runTask } = mockTaskRun();
            getTask.mockResolvedValue(undefined);
            await expect(runTask('task-id')).rejects.toThrow('inaccessible');
            expect(callTask).not.toHaveBeenCalled();
        });

        it('reuses an existing run without resolving the Actor or Task', async () => {
            const { client, resolveActor, runTask } = mockTaskRun();
            const runClient = client.run('existing');
            runClient.get = vi.fn();
            vi.mocked(runClient.get, { partial: true }).mockResolvedValue({ id: 'existing' });
            await runTask('task-id', { runId: 'existing' });
            expect(runClient.get).toHaveBeenCalledOnce();
            expect(resolveActor).not.toHaveBeenCalled();
            expect(client.task).not.toHaveBeenCalled();
        });
    });

    it('should apply default timeout to actor runs', async () => {
        // Arrange

        vi.spyOn(ApifyClient.prototype, 'actor').mockReturnValue({
            call: actorCallMock as ActorClient['call'],
            get: vi.fn(async () => ({ defaultRunOptions: {} }) as Actor) as ActorClient['get'],
        } as ActorClient);

        // Act
        await createTestRunners(new ApifyClient({ token: 'fake-token' }), testContext, async () => ({
            actorId: '123',
        })).run({ input: {} });

        // Assert
        expect(actorCallMock).toHaveBeenCalledTimes(1);
        expect(actorCallMock).toHaveBeenCalledWith(
            {},
            { build: undefined, log: null, timeout: DEFAULT_TEST_ACTOR_TIMEOUT_SECS },
        );
    });

    it('should respect the default actor run timeout if less', async () => {
        // Arrange
        vi.spyOn(ApifyClient.prototype, 'actor').mockReturnValue({
            call: actorCallMock as ActorClient['call'],
            get: vi.fn(async () => ({ defaultRunOptions: { timeoutSecs: 60 } }) as Actor) as ActorClient['get'],
        } as ActorClient);

        // Act
        await createTestRunners(new ApifyClient({ token: 'fake-token' }), testContext, async () => ({
            actorId: '123',
        })).run({ input: {} });

        // Assert
        expect(actorCallMock).toHaveBeenCalledTimes(1);
        expect(actorCallMock).toHaveBeenCalledWith({}, { build: undefined, log: null, timeout: 60 });
    });

    it('should share the run with anyone who has its link', async () => {
        // Arrange
        const originalMeta = testContext.task.meta;
        vi.spyOn(ApifyClient.prototype, 'actor').mockReturnValue({
            call: actorCallMock as ActorClient['call'],
            get: vi.fn(async () => ({ defaultRunOptions: {} }) as Actor) as ActorClient['get'],
        } as ActorClient);

        // Act
        await createTestRunners(new ApifyClient({ token: 'fake-token' }), testContext, async () => ({
            actorId: '123',
        })).run({ input: {} });

        // Assert
        expect(testContext.task.meta).toBe(originalMeta);
        expect(originalMeta).toMatchObject({
            actorFullName: '123',
            runId: 'fake-run-id',
            runLink: 'https://console.apify.com/view/runs/fake-run-id',
        });
        expect(ApifyClient.prototype.run).toHaveBeenCalledWith('fake-run-id');
        expect(runUpdateMock).toHaveBeenCalledWith({ generalAccess: 'ANYONE_WITH_ID_CAN_READ' });
        expect(testContext.annotate).toHaveBeenCalledWith(
            expect.stringContaining('https://console.apify.com/view/runs/fake-run-id'),
            'run_link',
        );
    });

    it.each([
        {
            name: 'message and terminal flag',
            status: { statusMessage: 'Scraped 5 items', isStatusMessageTerminal: true },
            expected: { statusMessage: 'Scraped 5 items', isStatusMessageTerminal: true },
        },
        {
            name: 'message without the flag',
            status: { statusMessage: 'Scraped 5 items', isStatusMessageTerminal: null },
            expected: { statusMessage: 'Scraped 5 items' },
        },
        {
            name: 'no flag without a message, which the API rejects',
            status: { isStatusMessageTerminal: true },
            expected: {},
        },
    ])('should keep the status message when sharing the run: $name', async ({ status, expected }) => {
        // Arrange
        const client = new ApifyClient({ token: 'fake-token' });
        const actor = client.actor('123');
        vi.spyOn(client, 'actor').mockReturnValue(actor);
        vi.spyOn(actor, 'get').mockResolvedValue(undefined);
        vi.spyOn(actor, 'call');
        vi.mocked(actor.call, { partial: true }).mockResolvedValue({ id: 'fake-run-id', ...status });

        // Act
        await createTestRunners(client, testContext, async () => ({
            actorId: '123',
        })).run({ input: {} });

        // Assert
        expect(runUpdateMock).toHaveBeenCalledExactlyOnceWith({
            generalAccess: 'ANYONE_WITH_ID_CAN_READ',
            ...expected,
        });
    });

    it('should only warn when the run cannot be shared', async () => {
        // Arrange
        vi.spyOn(ApifyClient.prototype, 'actor').mockReturnValue({
            call: actorCallMock as ActorClient['call'],
            get: vi.fn(async () => ({ defaultRunOptions: {} }) as Actor) as ActorClient['get'],
        } as ActorClient);
        runUpdateMock.mockRejectedValueOnce(new Error('Insufficient permissions'));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        // Act
        const result = createTestRunners(new ApifyClient({ token: 'fake-token' }), testContext, async () => ({
            actorId: '123',
        })).run({ input: {} });

        // Assert
        await expect(result).resolves.toBeDefined();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Insufficient permissions'));
        expect(testContext.annotate).toHaveBeenCalledTimes(1);
    });
});
