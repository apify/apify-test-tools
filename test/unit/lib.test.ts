import type { Actor, ActorClient, ActorRun, RunClient } from 'apify-client';
import { ApifyClient } from 'apify-client';
import type { TestContext } from 'vitest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_TEST_ACTOR_TIMEOUT_SECS } from '../../lib/consts.js';
import { _private } from '../../lib/lib.js';
import * as UtilsModule from '../../lib/utils.js';

const { createStartRunFn } = _private;

describe('createStartRunFn()', () => {
    const actorCallMock = vi.fn(async () => Promise.resolve({ id: 'fake-run-id' } as ActorRun));
    const testContext = { task: {}, annotate: vi.fn() as TestContext['annotate'] } as TestContext;

    const runUpdateMock = vi.fn(async () => Promise.resolve({ id: 'fake-run-id' } as ActorRun));

    vi.spyOn(UtilsModule, 'sleep').mockResolvedValue(undefined);

    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(ApifyClient.prototype, 'run').mockReturnValue({
            update: runUpdateMock as RunClient['update'],
        } as RunClient);
    });

    it('should apply default timeout to actor runs', async () => {
        // Arrange

        vi.spyOn(ApifyClient.prototype, 'actor').mockReturnValue({
            call: actorCallMock as ActorClient['call'],
            get: vi.fn(async () => ({ defaultRunOptions: {} }) as Actor) as ActorClient['get'],
        } as ActorClient);

        // Act
        await createStartRunFn(new ApifyClient({ token: 'fake-token' }), testContext, async () => ({
            actorId: '123',
        }))({ input: {} });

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
        await createStartRunFn(new ApifyClient({ token: 'fake-token' }), testContext, async () => ({
            actorId: '123',
        }))({ input: {} });

        // Assert
        expect(actorCallMock).toHaveBeenCalledTimes(1);
        expect(actorCallMock).toHaveBeenCalledWith({}, { build: undefined, log: null, timeout: 60 });
    });

    it('should share the run with anyone who has its link', async () => {
        // Arrange
        vi.spyOn(ApifyClient.prototype, 'actor').mockReturnValue({
            call: actorCallMock as ActorClient['call'],
            get: vi.fn(async () => ({ defaultRunOptions: {} }) as Actor) as ActorClient['get'],
        } as ActorClient);

        // Act
        await createStartRunFn(new ApifyClient({ token: 'fake-token' }), testContext, async () => ({
            actorId: '123',
        }))({ input: {} });

        // Assert
        expect(ApifyClient.prototype.run).toHaveBeenCalledWith('fake-run-id');
        expect(runUpdateMock).toHaveBeenCalledWith({ generalAccess: 'ANYONE_WITH_ID_CAN_READ' });
        expect(testContext.annotate).toHaveBeenCalledWith(
            expect.stringContaining('https://console.apify.com/view/runs/fake-run-id'),
            'run_link',
        );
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
        const result = createStartRunFn(new ApifyClient({ token: 'fake-token' }), testContext, async () => ({
            actorId: '123',
        }))({ input: {} });

        // Assert
        await expect(result).resolves.toBeDefined();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Insufficient permissions'));
        expect(testContext.annotate).toHaveBeenCalledTimes(1);
    });
});
