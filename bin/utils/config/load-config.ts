import { selectActors } from '../../actor-filtering.js';
import type { ActorConfig } from '../../types.js';
import { safeReadJsonObjectFile } from '../json-file.js';
import { ExistingFile, type RelativeDir } from '../path/repo-relative.js';
import { readActorJson } from './actor-json.js';
import { validateActorPaths } from './actor-paths.js';
import { parseConfigFile } from './parser.js';
import type { ResolvedActorConfig, ValidatedActorConfig } from './structures/base.js';

export const CONFIG_FILE_NAME = 'apify-test-tools.config.json';

// #region utils

const findOverlappingContextPaths = (contextPaths: RelativeDir[]): [RelativeDir, RelativeDir] | undefined => {
    for (let i = 0; i < contextPaths.length; i++) {
        for (let j = i + 1; j < contextPaths.length; j++) {
            if (contextPaths[i].contains(contextPaths[j]) || contextPaths[j].contains(contextPaths[i])) {
                return [contextPaths[i], contextPaths[j]];
            }
        }
    }
    return undefined;
};

// #endregion

// #region stages

/** Read and parse the config file before any Actor paths are accessed. */
const readParsedConfig = () => {
    let configFile: ExistingFile;
    try {
        configFile = new ExistingFile(CONFIG_FILE_NAME);
    } catch {
        throw new Error(
            `Config file "${CONFIG_FILE_NAME}" not found in the current directory. ` +
                `Please create one with the required actor entries.`,
        );
    }
    const file = safeReadJsonObjectFile(configFile);
    if (file.success) {
        return parseConfigFile(file.contents);
    }

    switch (file.reason) {
        case 'invalid-json':
            // TODO: support .jsonc
            throw new Error(`Config file "${CONFIG_FILE_NAME}" contains invalid JSON and cannot be parsed.`);
        // Valid JSON that isn't an object can't carry a mode and its Actors either.
        case 'not-an-object':
            throw new Error(`Config file "${CONFIG_FILE_NAME}" must be a JSON object with a "mode".`);
        default:
            throw new Error(
                `Config file "${CONFIG_FILE_NAME}" not found in the current directory. ` +
                    `Please create one with the required actor entries.`,
            );
    }
};

/**
 * Resolves one normalized entry against the repo, reading the actor's `.actor/actor.json`
 * for its `dockerContextDir` and deciding which paths count as the actor's context.
 */
export const loadActorConfig = (entry: ValidatedActorConfig): ActorConfig => {
    const { folder } = entry;
    const actorJson = readActorJson(entry);
    const { dockerContextDir } = actorJson;
    const contextPaths = [...(entry.overrideActorContext ?? [dockerContextDir])];

    // The actor's own folder is always part of its context. When an explicit "overrideActorContext"
    // doesn't already cover it, add it automatically instead of failing the workflow.
    if (!contextPaths.some((contextPath) => contextPath.contains(folder))) {
        contextPaths.push(folder);
    }

    const overlap = findOverlappingContextPaths(contextPaths);
    if (overlap) {
        throw new Error(
            `Invalid context paths for folder "${folder}" in "${CONFIG_FILE_NAME}": ` +
                `"${overlap[0]}" and "${overlap[1]}" overlap. Context paths must not be prefixes of one another.`,
        );
    }

    return {
        actorFullName: entry.actorFullName,
        folder: entry.folder,
        buildTokenEnvVar: entry.buildTokenEnvVar,
        testTokenEnvVar: entry.testTokenEnvVar,
        actorJson,
        dockerContextDir,
        contextPaths,
    };
};

// #endregion

export const readConfigFile = async (selection: { actors: string[]; ignore: string[] }) => {
    const { actors, platformTestsGlob } = readParsedConfig();
    const validatedActors = validateActorPaths(actors);

    const actorConfigs: ActorConfig[] = [];
    for (const actor of validatedActors) {
        // Sequential on purpose: the first actor with a problem should be the one reported.
        actorConfigs.push(loadActorConfig(actor));
    }

    return { actorConfigs: selectActors(selection, actorConfigs), platformTestsGlob };
};

type PathlessConfig = Omit<ResolvedActorConfig, 'folder' | 'overrideActorContext'>;
/** Read settings shared by all commands without initializing or validating local paths. */
export const readBaseConfigFile = async () => {
    const { actors } = readParsedConfig();
    return actors.map(
        ({ actorFullName, buildTokenEnvVar, testTokenEnvVar }) =>
            // using `satisfies` here instead of return type annotation
            // so its not shown as `PathlessConfig` type on output or IDE, but the expanded form
            ({
                actorFullName,
                buildTokenEnvVar,
                testTokenEnvVar,
            }) satisfies PathlessConfig,
    );
};

/** The env var each Actor's platform tests run with, by full name. `test` needs no local paths for it. */
export const readTestTokenEnvVars = async (): Promise<Map<string, string>> => {
    const baseConfigs = await readBaseConfigFile();
    return new Map(baseConfigs.map(({ actorFullName, testTokenEnvVar }) => [actorFullName, testTokenEnvVar]));
};
