import z from 'zod';

import { ExistingDirSchema, RelativeDirSchema } from '../path/schema.js';
import type { ResolvedActorConfig, ValidatedActorConfig } from './structures/base.js';

// Strips a trailing slash so config-declared paths ("actors/shopify/" vs "actors/shopify") compare equal.
const stripTrailingSlash = (pathValue: string): string => pathValue.replace(/\/+$/, '');

// The repo root may be written as ".", "./", "/" or ""; everything downstream spells it "".
const normalizeFolder = (folder: string): string => {
    const stripped = stripTrailingSlash(folder);
    return stripped === '.' ? '' : stripped;
};

const ValidatedConfigSchema = z.array(
    z.object({
        actorFullName: z.string(),
        folder: ExistingDirSchema,
        buildTokenEnvVar: z.string(),
        testTokenEnvVar: z.string(),
        overrideActorContext: z.array(RelativeDirSchema).optional(),
    }),
);

/** Normalize and initialize paths, including checking that actor folders exist. */
function initializePaths(body: ResolvedActorConfig[]): ValidatedActorConfig[] {
    const normalized = body.map((entry) => ({
        ...entry,
        folder: normalizeFolder(entry.folder),
        overrideActorContext: entry.overrideActorContext?.map(stripTrailingSlash),
    }));
    const parsed = ValidatedConfigSchema.safeParse(normalized);
    if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
    return parsed.data;
}

/** Check rules that involve more than one Actor, using initialized paths for comparisons. */
function verifyConfiguration(body: ValidatedActorConfig[]): void {
    const seenFolders = new Set<string>();
    const seenActorFullNames = new Set<string>();
    const errors: string[] = [];
    for (const entry of body) {
        // TODO: drop folder uniqueness (this requires several changes on other places)
        if (seenFolders.has(entry.folder.path)) {
            errors.push(`Duplicate folder "${entry.folder.path}". Each actor must have a unique folder.`);
        } else {
            seenFolders.add(entry.folder.path);
        }

        if (seenActorFullNames.has(entry.actorFullName)) {
            errors.push(`Duplicate actor "${entry.actorFullName}". Each entry must point at a different actor.`);
        } else {
            seenActorFullNames.add(entry.actorFullName);
        }
    }

    if (errors.length > 0) throw new Error(errors.join('\n'));
}

export function validateActorPaths(actors: ResolvedActorConfig[]): ValidatedActorConfig[] {
    const initialized = initializePaths(actors);
    verifyConfiguration(initialized);
    return initialized;
}
