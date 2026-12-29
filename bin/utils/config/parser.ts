import z from 'zod';

import { GroupedConfigSchema, resolveGroupedActors } from './structures/grouped.js';

export const ConfigFileSchema = z
    .object({
        $schema: z.string().optional().describe('JSON Schema location for editor validation and autocompletion.'),
        mode: z.enum(['grouped']).describe('Configuration mode. Set this to "grouped".'),
        ...GroupedConfigSchema.shape,
        platformTestsGlob: z
            .string()
            .min(1)
            .default('test/platform/**')
            .describe(
                'Repository-relative glob for platform tests and their helpers. Matching changes count as test changes.',
            ),
    })
    .meta({ additionalProperties: false });

/** Validate the config and apply group defaults without accessing Actor paths. */
export function parseConfigFile(body: unknown) {
    const parsed = ConfigFileSchema.safeParse(body);
    if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
    return {
        actors: resolveGroupedActors(parsed.data),
        platformTestsGlob: parsed.data.platformTestsGlob,
    };
}
