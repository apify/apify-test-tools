import type { ActorBuild } from '../lib/types.js';
import { logger } from './logger.js';
import type { TestTarget } from './stdin-input.js';
import { CONFIG_FILE_NAME } from './utils/config/load-config.js';

interface WithTestTokensOptions {
    /** The env var each Actor's tests run with, by full name, as the config resolves it */
    testTokenEnvVars: Map<string, string>;
    env?: NodeJS.ProcessEnv;
}

/** A target as `test` read it, with the env var its tests run with */
export type TargetWithToken = TestTarget & Pick<ActorBuild, 'testTokenEnvVar'>;

/**
 * Hands each target the env var its tests run with, from the config.
 *
 * Nothing here fails the run: `get-actor-configs` lists every Actor in the repository, also ones no platform test
 * uses. An Actor that isn't in the config, or whose token isn't set, gets a warning, and the lib fails only its tests.
 */
export const withTestTokens = (
    targets: TestTarget[],
    { testTokenEnvVars, env = process.env }: WithTestTokensOptions,
): TargetWithToken[] => {
    const resolved = targets.map((target): TargetWithToken => {
        const testTokenEnvVar = testTokenEnvVars.get(target.actorFullName);
        return { ...target, ...(testTokenEnvVar && { testTokenEnvVar }) };
    });
    warnAboutMissingTokens(resolved, env);
    return resolved;
};

/** One warning per Actor without a test token in the config, and one per env var that isn't set. */
const warnAboutMissingTokens = (targets: ActorBuild[], env: NodeJS.ProcessEnv) => {
    const unset = new Map<string, string[]>();
    for (const { actorFullName, testTokenEnvVar } of targets) {
        if (!testTokenEnvVar) {
            logger.warn(`Actor ${actorFullName} is not in ${CONFIG_FILE_NAME}, so its tests will fail.`);
        } else if (!env[testTokenEnvVar]) {
            unset.set(testTokenEnvVar, [...(unset.get(testTokenEnvVar) ?? []), actorFullName]);
        }
    }
    for (const [tokenEnvVar, actorIds] of unset) {
        logger.warn(`${tokenEnvVar} is not set, so the tests of ${actorIds.join(', ')} will fail.`);
    }
};
