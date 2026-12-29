import type { ExistingDir, RelativeDir } from '../../path/repo-relative.js';

// The lib checks the IDs tests name their Actors by with the same regex
export { ACTOR_FULL_NAME_REGEX } from '../../../../lib/consts.js';

/** An Actor entry with its group settings applied, before its paths are checked. */
export interface ResolvedActorConfig {
    actorFullName: string;
    folder: string;
    /** The env var holding the token that builds the Actor */
    buildTokenEnvVar: string;
    /** The env var holding the token the platform tests run the Actor with */
    testTokenEnvVar: string;
    overrideActorContext: string[] | undefined;
}

export interface ValidatedActorConfig extends Omit<ResolvedActorConfig, 'folder' | 'overrideActorContext'> {
    folder: ExistingDir;
    overrideActorContext?: RelativeDir[];
}
