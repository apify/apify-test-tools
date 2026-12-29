import z from 'zod';

import { ACTOR_FULL_NAME_REGEX, type ResolvedActorConfig } from './base.js';

// v1 renamed the build token's field so it reads apart from testTokenEnvVar. Without this, zod would drop an Actor's
// old tokenEnvVar without a word and build it with its group's token.
const tokenEnvVarRenameMessage = 'tokenEnvVar is renamed to buildTokenEnvVar';
const renamedTokenEnvVar = z
    .never({ error: tokenEnvVarRenameMessage })
    .optional()
    .meta({ errorMessage: tokenEnvVarRenameMessage, doNotSuggest: true });

// The test token has no default, so each repo chooses who the tests run as and what that token may do
const requiredTokenEnvVar = (field: string) =>
    z
        .string({
            error: (issue) =>
                issue.input === undefined
                    ? `${field} is required. See the token permissions in the README: https://github.com/apify/apify-test-tools#token-permissions`
                    : undefined,
        })
        .min(1);

const buildTokenDescription = 'Name of the environment variable holding the Apify API token used to build Actors.';
const testTokenDescription =
    'Name of the environment variable holding the Apify API token used to run Actors in platform tests.';
const actorContextOverride = z
    .array(z.string())
    .optional()
    .describe(
        'Repository-relative paths to watch for Actor changes. Replaces dockerContextDir for change detection. The Actor folder is always included.',
    );

export const GroupedConfigSchema = z.object({
    groups: z
        .record(
            z.string(),
            z
                .object({
                    actors: z
                        .array(
                            z
                                .object({
                                    folder: z
                                        .string()
                                        .describe(
                                            'Repository-relative path to the Actor folder containing .actor/actor.json.',
                                        ),
                                    actorFullName: z
                                        .string()
                                        .regex(ACTOR_FULL_NAME_REGEX)
                                        // JSON Schema patterns have no flags. Include uppercase ASCII from the runtime /i match.
                                        .meta({
                                            description:
                                                'Full Actor name in owner/name format, such as apify/web-scraper.',
                                            pattern: ACTOR_FULL_NAME_REGEX.source.replace(/a-z(?!A-Z)/g, 'a-zA-Z'),
                                        }),
                                    // these allow overrides from stuff set at the group level
                                    buildTokenEnvVar: z.string().min(1).optional().describe(buildTokenDescription),
                                    tokenEnvVar: renamedTokenEnvVar,
                                    testTokenEnvVar: z.string().min(1).optional().describe(testTokenDescription),
                                    overrideActorContext: actorContextOverride,
                                })
                                // Catch typos in editors while preserving the runtime contract for existing configs.
                                .meta({ additionalProperties: false }),
                        )
                        .min(1)
                        .describe('Actors in this group. Each Actor can override the group settings.'),
                    buildTokenEnvVar: requiredTokenEnvVar('buildTokenEnvVar').describe(buildTokenDescription),
                    tokenEnvVar: renamedTokenEnvVar,
                    testTokenEnvVar: requiredTokenEnvVar('testTokenEnvVar').describe(testTokenDescription),
                    overrideActorContext: actorContextOverride,
                })
                .meta({ additionalProperties: false }),
        )
        .refine((data) => Object.keys(data).length > 0, 'Invalid input: At least one configuration group is required.')
        .meta({ minProperties: 1, description: 'Actor groups and their shared settings, keyed by group label.' }),
});

export function resolveGroupedActors({ groups }: z.infer<typeof GroupedConfigSchema>): ResolvedActorConfig[] {
    return Object.values(groups).flatMap((entry) =>
        entry.actors.map((actor) => ({
            buildTokenEnvVar: entry.buildTokenEnvVar,
            testTokenEnvVar: entry.testTokenEnvVar,
            overrideActorContext: entry.overrideActorContext,
            // last so actor can override stuff from the group
            ...actor,
        })),
    );
}
