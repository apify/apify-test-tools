#!/usr/bin/env -S node --no-warnings

import process from 'node:process';

import yargs, { type Options } from 'yargs';
// eslint-disable-next-line import/extensions --- With .js, it cannot find types
import { hideBin } from 'yargs/helpers';

import { getAffectedActors } from './affected-actors.js';
import { buildOrReuseActors, DEFAULT_VERSION_KEYWORD, deleteOldBuilds, WAIT_UNTIL_CHOICES } from './build.js';
import { runBuildsFromLocal } from './from-local-files/build-from-local.js';
import { resolveRepoUrl } from './git.js';
import { logger, logLevels } from './logger.js';
import { notify, notifyOnChoices } from './notify.js';
import { writeJson } from './output.js';
import { PR_TESTING_BRANCH } from './pr-testing-branch.js';
import { runTests } from './run-tests.js';
import { setupTestVersions, TEST_VERSION_NUMBER } from './setup-test-version.js';
import { parseBuildInput, parseNotifyInput, parseTestTargets, readStdin } from './stdin-input.js';
import { readConfigFile } from './utils/config/load-config.js';

/**
 * Middlewares to be run before every command execution
 */
const middlewares = [(args: { logLevel: (typeof logLevels)[number] }) => logger.setLevel(args.logLevel)];

/*
 * Option groups shared across commands. Each is a plain object passed to `.options()`, so a command's
 * builder composes them by chaining (`y.options(affectedRangeOptions).options(actorSelectionOptions)`)
 * instead of nesting wrapper functions. `as const` keeps literals like `demandOption: true` so yargs
 * can infer non-optional types; `satisfies` validates the shape without widening it.
 */

/**
 * Where to build the Actors from. Defaults to the `origin` remote, which is then checked against each
 * Actor's default version. Passing it explicitly skips that check (see assertRepoUrlMatchesDefaultVersion).
 */
const repoUrlOptions = {
    'repo-url': { type: 'string' },
} as const satisfies Record<string, Options>;

/**
 * Actor-selection flags, applied to every command that reads the actor config so a caller can
 * narrow the set it operates on (e.g. two-stage releases: `--ignore X`, then `--actors X`).
 *  */
const actorSelectionOptions = {
    actors: { type: 'string', array: true, default: [] as string[] },
    ignore: { type: 'string', array: true, default: [] as string[] },
} as const satisfies Record<string, Options>;

/**
 * Commit range for get-affected-actors, which always ends at the checked-out HEAD. `base` and `since` combine:
 * `base` alone is a branch's own commits (a PR), `since` alone is everything after a commit (a release), both is
 * a branch after its last validated commit.
 */
const affectedRangeOptions = {
    base: { type: 'string', describe: 'Only count commits on HEAD that are not on this branch' },
    since: {
        type: 'string',
        describe: 'Only count commits after this one. Ignored with --base if it is not on the branch',
    },
    'stored-builds': {
        type: 'string',
        describe:
            'JSON file with the builds earlier runs of the PR made, as build prints them. Actors with only test ' +
            'changes get theirs in testChangedActors, so build reuses it. A missing file has none',
    },
} as const satisfies Record<string, Options>;

/**
 * For commands that change something (builds, deletes, Slack posts). A dry run still does every read and check
 * the real run does, credentials included, and only skips the writes. So it needs the same tokens, though
 * read-only ones are enough. Read-only commands don't take it since they have nothing to skip.
 */
const dryRunOptions = {
    'dry-run': {
        type: 'boolean',
        default: false,
        describe: 'Do every read and check (tokens included) but change nothing; print what would be done',
    },
} as const satisfies Record<string, Options>;

/** Flags of `build`, which builds exactly the Actors it is given. */
const buildOptions = {
    'version-number': {
        type: 'string',
        demandOption: true,
        describe: `Version to build, like 0.1, or "${DEFAULT_VERSION_KEYWORD}" for each Actor's default version`,
        coerce: (value: string) => {
            if (value !== DEFAULT_VERSION_KEYWORD && !/^\d+\.\d+$/.test(value)) {
                throw new Error(
                    `--version-number must look like 0.1 or be "${DEFAULT_VERSION_KEYWORD}", got "${value}"`,
                );
            }
            return value;
        },
    },
    'wait-until': {
        choices: WAIT_UNTIL_CHOICES,
        default: 'finished' as const,
        describe:
            'finished: wait for the builds to succeed. docker-build: return once each new build has cloned the ' +
            'source, passed the actor.json and schema checks and started its Docker build, e.g. to free a shared ' +
            '--source-branch sooner; `test` then waits for the builds to finish',
    },
} as const satisfies Record<string, Options>;

/**
 * Build from a fixed branch rather than the checked-out one, as the PR workflow does. The version must already exist,
 * and once it builds from the branch, the build needs no permission to change the Actor.
 */
const sourceBranchOptions = {
    'source-branch': {
        type: 'string',
        describe:
            'Build from this branch of the remote, as it is there, instead of the checked-out one. The version must ' +
            'already exist (see setup-test-version)',
    },
    'source-commit': {
        type: 'string',
        implies: 'source-branch',
        describe:
            'The full SHA of the commit --source-branch is expected to be at. Fail when a build was built from ' +
            'another one, e.g. because its version points elsewhere or the branch moved in between',
        coerce: (value: string | undefined) => {
            if (value !== undefined && !/^[0-9a-f]{40}$/.test(value)) {
                throw new Error(`--source-commit must be a full commit SHA, got "${value}"`);
            }
            return value;
        },
    },
} as const satisfies Record<string, Options>;

/** Flags of `setup-test-version`. */
const setupTestVersionOptions = {
    'version-number': {
        type: 'string',
        default: TEST_VERSION_NUMBER,
        describe: 'The test version to set up',
        coerce: (value: string) => {
            if (!/^\d+\.\d+$/.test(value)) throw new Error(`--version-number must look like 0.99, got "${value}"`);
            return value;
        },
    },
    'source-branch': {
        type: 'string',
        default: PR_TESTING_BRANCH,
        describe: 'The branch the test version builds from',
    },
} as const satisfies Record<string, Options>;

/** For the commands that build a version other than the default one, see assertEnvVarsMatchDefaultVersion. */
const envVarsSyncOptions = {
    'require-env-vars-in-sync': {
        type: 'boolean',
        default: false,
        describe: "Fail unless the built version's env var names match the default version's",
    },
} as const satisfies Record<string, Options>;

/** Flags of `test`, which runs the repository's vitest on the Actors piped in, e.g. the builds from `build`. */
const testOptions = {
    'test-files-glob': {
        type: 'string',
        default: 'test/platform/**',
        describe: 'Glob (from the repo root) of the test files to run. Quote it, so the shell does not expand it',
    },
    'vitest-output-file': { type: 'string', describe: "Also keep vitest's own JSON report there, e.g. to upload it" },
    reporter: {
        type: 'string',
        describe:
            'Vitest reporter (https://vitest.dev/guide/reporters) to add to `default` and `json`, which are always on, ' +
            'e.g. github-actions. Repeat it for more',
        // A plain string, not `array: true`: yargs would fill an array option with the arguments after it too. A
        // repeated flag still comes as an array, a single one as a string, so both are normalized to an array.
        coerce: (value: string | string[] | undefined) => (value === undefined ? [] : [value].flat()),
    },
} as const satisfies Record<string, Options>;

/**
 * Flags of `notify`, one target per call: posting to more places is calling it again. Some flags only fit one kind
 * of input; `notify` fails on the others rather than ignoring them.
 */
const notifyOptions = {
    'slack-channel': {
        type: 'string',
        describe: 'Slack channel to post to',
        // yargs collects a repeated flag into an array, which would reach Slack as one comma-joined channel
        coerce: (value: string | string[]) => {
            if (Array.isArray(value)) {
                throw new Error('--slack-channel takes one channel, call notify once for each channel');
            }
            return value;
        },
    },
    on: {
        choices: notifyOnChoices,
        default: 'failure' as const,
        describe: 'Tests only: notify only when tests fail, or always',
    },
    title: {
        type: 'string',
        describe: 'Tests only: what the message calls the run, e.g. the CI workflow name',
    },
    'job-url': {
        type: 'string',
        describe: 'Tests only: link to the CI job, included in the message',
    },
    'repo-url': {
        type: 'string',
        describe: 'Releases only: the repository the release is named after. Defaults to the origin remote',
    },
} as const satisfies Record<string, Options>;

/** Global flags, available to every command. */
const globalOptions = {
    'log-level': {
        type: 'string',
        choices: logLevels,
        default: 'info',
        describe: 'Minimum diagnostic level written to stderr; silent disables logging',
    },
} as const satisfies Record<string, Options>;

await yargs()
    .scriptName('apify-test-tools')
    .options(globalOptions)
    .middleware(middlewares)
    .command(
        'get-actor-configs',
        '',
        (y) => y.options(actorSelectionOptions),
        async ({ actors, ignore }) => {
            const actorConfigs = await readConfigFile({ actors, ignore });
            writeJson(actorConfigs);
        },
    )
    .command(
        'get-affected-actors',
        'Find the Actors whose context changed in a commit range ending at the checked-out HEAD',
        (y) => y.options(affectedRangeOptions).options(actorSelectionOptions),
        async (args) => {
            writeJson(await getAffectedActors(args));
        },
    )
    .command(
        'test',
        'Run the tests of the Actors listed on stdin (builds from build, or get-actor-configs for default builds), and print a report for notify',
        (y) => y.options(testOptions),
        async (args) => {
            const report = await runTests({
                testFilesGlob: args.testFilesGlob,
                targets: parseTestTargets(await readStdin()),
                vitestOutputFile: args.vitestOutputFile,
                reporters: args.reporter,
            });
            writeJson(report);
            // The report is printed either way, so `notify` later in the pipe still hears about the failure
            if (!report.success) process.exitCode = 1;
        },
    )
    .command(
        'notify',
        'Tell the target about a test run (the output of test) or a release (of get-affected-actors) on stdin',
        (y) => y.options(notifyOptions).options(dryRunOptions),
        async (args) => {
            await notify({
                input: parseNotifyInput(await readStdin()),
                slackChannel: args.slackChannel,
                on: args.on,
                title: args.title,
                jobUrl: args.jobUrl,
                repoUrl: args.repoUrl,
                dryRun: args.dryRun,
            });
        },
    )
    .command(
        'build',
        'Build the Actors listed on stdin, as {"actors": [{"actorFullName": ...}]}, from the checked-out branch. ' +
            'An Actor listed with a "build" (from testChangedActors of get-affected-actors) reuses it while it exists',
        (y) =>
            y
                .options(buildOptions)
                .options(repoUrlOptions)
                .options(sourceBranchOptions)
                .options(envVarsSyncOptions)
                .options(dryRunOptions),
        async (args) => {
            const input = parseBuildInput(await readStdin());
            const names = input.actors.map(({ actorFullName }) => actorFullName);
            // An empty --actors selects every Actor, but an empty list here means there is nothing to build. The configs
            // are picked by name, so an Actor listed twice (e.g. in two lists of get-affected-actors) is built once
            const actorConfigs = names.length > 0 ? await readConfigFile({ actors: names, ignore: [] }) : [];
            const builds = await buildOrReuseActors({
                targets: input.actors,
                actorConfigs,
                versionNumber: args.versionNumber,
                repoUrl: args.repoUrl,
                sourceBranch: args.sourceBranch,
                sourceCommit: args.sourceCommit,
                dryRun: args.dryRun,
                requireEnvVarsInSync: args.requireEnvVarsInSync,
                waitUntil: args.waitUntil,
            });
            writeJson(builds);
        },
    )
    .command(
        'setup-test-version',
        'Point the test version of the Actors at a fixed branch for good, so CI can build it with a token that may ' +
            'only build. Needs a token that can change the Actors. Run once, and again when an Actor is added or moved',
        (y) =>
            y
                .options(setupTestVersionOptions)
                .options(actorSelectionOptions)
                .options(repoUrlOptions)
                .options(dryRunOptions),
        async ({ actors, ignore, versionNumber, sourceBranch, repoUrl, dryRun }) => {
            const actorConfigs = await readConfigFile({ actors, ignore });
            const setups = await setupTestVersions({
                actorConfigs,
                ...(await resolveRepoUrl(repoUrl)),
                versionNumber,
                sourceBranch,
                dryRun,
            });
            writeJson(setups);
        },
    )
    .command(
        'build-from-local',
        '',
        (y) => y.options(actorSelectionOptions).options(envVarsSyncOptions).options(dryRunOptions),
        async ({ actors, ignore, dryRun, requireEnvVarsInSync }) => {
            const actorConfigs = await readConfigFile({ actors, ignore });
            const builds = await runBuildsFromLocal({ actorConfigs, dryRun, requireEnvVarsInSync });
            writeJson(builds);
        },
    )
    .command(
        'delete-old-builds',
        '',
        (y) => y.options(actorSelectionOptions).options(dryRunOptions),
        async ({ actors, ignore, dryRun }) => {
            const actorConfigs = await readConfigFile({ actors, ignore });
            await deleteOldBuilds(actorConfigs, { dryRun });
        },
    )
    .strict()
    .demandCommand(1, 'Command is required')
    .fail((msg, err, yargsInstance) => {
        // Errors thrown from a command handler (e.g. an unknown actor passed to --actors/--ignore,
        // or a missing config file) arrive here as `err`. A malformed selection must fail loudly
        // rather than silently operate on the wrong set of actors — print the message, no stack.
        if (err) {
            logger.error(`[ERROR]: ${err.message}`);
        } else {
            // Argument-parsing/validation failure — keep yargs' usage output.
            logger.error(yargsInstance.help());
            logger.error(`\n${msg}`);
        }
        process.exit(1);
    })
    .parse(hideBin(process.argv));
