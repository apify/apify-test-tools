import z from 'zod';

import { ACTOR_FULL_NAME_REGEX } from './consts.js';

export const testTargetSchema = z.object({
    actorFullName: z.string().regex(ACTOR_FULL_NAME_REGEX, "Expected the Actor's full name, as owner/name"),
    buildId: z.string().optional(),
    buildNumber: z.string().optional(),
    /** From `build --wait-until docker-build`: the build was still running, so the Actor's tests wait for it first */
    finished: z.literal(false).optional(),
});
