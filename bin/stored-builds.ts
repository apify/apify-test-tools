import fs from 'node:fs/promises';

import z from 'zod';

import { debug } from './logger.js';

/**
 * A build of a PR branch that an earlier run of the PR workflow made and tested. The workflow keeps the builds `build`
 * printed in its cache, next to the last validated commit. Other fields are ignored.
 */
const storedBuildSchema = z.object({
    actorFullName: z.string(),
    buildId: z.string(),
    actorRawId: z.string(),
    buildNumber: z.string(),
});

export type StoredBuild = z.infer<typeof storedBuildSchema>;

/**
 * Reads the stored builds. Entries without a `buildId` are the default builds `build` passes through, so they are
 * skipped. A missing file (the first run, or an evicted cache) has none. Invalid contents are reported to the caller
 * so it can explain why stored builds are unavailable. Other I/O errors propagate.
 */
export const readStoredBuilds = async (
    filePath: string | undefined,
): Promise<{ builds: StoredBuild[]; invalid?: string }> => {
    if (!filePath) return { builds: [] };
    let raw: string;
    try {
        raw = await fs.readFile(filePath, 'utf8');
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
            debug('Stored builds file "%s" not found. No stored builds to reuse.', filePath);
            return { builds: [] };
        }
        throw error;
    }
    try {
        const entries = z.array(z.looseObject({})).parse(JSON.parse(raw));
        return { builds: z.array(storedBuildSchema).parse(entries.filter((entry) => entry.buildId !== undefined)) };
    } catch (error) {
        return { builds: [], invalid: error instanceof Error ? error.message : String(error) };
    }
};
