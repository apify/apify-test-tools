#!/usr/bin/env node
// Runs apify-test-tools and passes it only the Apify tokens it needs, no other secrets are leaked.
//
//     jq ... | node .github/scripts/run-with-apify-tokens.mjs --tokens build apify-test-tools build --version-number 0.99
//     node .github/scripts/run-with-apify-tokens.mjs --tokens test apify-test-tools test < builds.json
//
// `--tokens build` passes the tokens that build the Actors, each Actor's `buildTokenEnvVar` in the repo's
// apify-test-tools.config.json. `--tokens test` passes the tokens the platform tests run with, each
// Actor's `testTokenEnvVar`.
//
// The step passes the CONFIG_SECRETS secret in the env var of the same name: a JSON object of secret
// name -> value, the only place the tokens are read from. The token names come from the repo's
// apify-test-tools.config.json, read with apify-test-tools' own parser, so the two can't drift.
// Everything else in CONFIG_SECRETS is left out, and CONFIG_SECRETS itself is dropped, so the blob
// never reaches the CLI or anything under node_modules. Variables the step sets itself, like
// SCRIPTS_PATH, pass through.
//
// The command runs without a shell, so branch names and other interpolated arguments are passed
// through as literal argv entries.
//
// The command and everything it runs (for `test`, the repo's tests and their whole import graph) must not change
// the job environment: a line in $GITHUB_ENV like NODE_OPTIONS=--require /tmp/x.js, or a fake `node` or `jq` in
// $GITHUB_PATH, would run that code in every later step, with that step's secrets. The wrapper never writes to
// either file, so anything added while the command ran came from it: the wrapper drops the addition and fails.
// It also refuses to start when NODE_OPTIONS is set, since that's how such an addition from an earlier step would
// load code into this process, next to the CONFIG_SECRETS blob.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

import { CONFIG_FILE_NAME, readBaseConfigFile } from '../bin/utils/config/load-config.js';

function fail(message: string): never {
    console.error(message);
    process.exit(1);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const TOKEN_FIELDS = { build: 'buildTokenEnvVar', test: 'testTokenEnvVar' } as const;
type TokenKind = keyof typeof TOKEN_FIELDS;
const isTokenKind = (value: string | undefined): value is TokenKind => value === 'build' || value === 'test';

// Nothing in the workflows sets NODE_OPTIONS. Checked before reading any secret, though by then a --require has
// already run: this catches it, it can't stop it. The install-dependencies check is what stops it.
if (process.env.NODE_OPTIONS) {
    fail(
        'NODE_OPTIONS is set, so an earlier step may have added code that Node.js loads into every process. ' +
            'Not passing any token. Look for a step that writes NODE_OPTIONS to $GITHUB_ENV.',
    );
}

const [flag, kind, command, ...args] = process.argv.slice(2);
if (flag !== '--tokens' || !isTokenKind(kind) || !command) {
    fail('Usage: run-with-apify-tokens.mjs --tokens <build|test> <command> [args...]');
}
const tokenField = TOKEN_FIELDS[kind];

const { CONFIG_SECRETS, ...baseEnv } = process.env;

// Never includes the parse error: Node quotes the input in it, and the input is a secret.
const unpackConfigSecrets = (): Record<string, unknown> => {
    if (!CONFIG_SECRETS) return {};
    let value: unknown;
    try {
        value = JSON.parse(CONFIG_SECRETS);
    } catch {
        fail('The CONFIG_SECRETS secret is not valid JSON.');
    }
    if (!isRecord(value)) {
        fail('The CONFIG_SECRETS secret must be a JSON object.');
    }
    return value;
};

const secrets = unpackConfigSecrets();

let actorConfigs: Awaited<ReturnType<typeof readBaseConfigFile>>;
try {
    actorConfigs = await readBaseConfigFile();
} catch (error) {
    fail(error instanceof Error ? error.message : String(error));
}

const tokenNames = [...new Set(actorConfigs.map((actorConfig) => actorConfig[tokenField]))].sort();

// Declared but absent is a warning, not an error. A repo can carry an Actor whose token isn't
// configured and still build fine as long as that Actor never changes, and apify-test-tools raises
// a precise error naming the Actor at the point it actually needs the token.
const missing = tokenNames.filter((name) => !(name in secrets));
if (missing.length > 0) {
    console.error(
        `Warning: ${CONFIG_FILE_NAME} declares ${missing.join(', ')} as \`${tokenField}\`, but the ` +
            `CONFIG_SECRETS secret has no such entry. Add it to CONFIG_SECRETS in the calling workflow's ` +
            `\`secrets:\` if a ${kind} fails on a missing token.`,
    );
}

const present = tokenNames.filter((name) => name in secrets);

// Names only. The values are secrets and must never be printed, even though the runner masks
// registered secrets in logs.
console.error(`Passing ${present.length} ${kind} token(s) to \`${command}\`: ${present.join(', ') || '(none)'}`);

const env = { ...baseEnv };
for (const name of present) {
    const value = secrets[name];
    if (typeof value !== 'string') fail(`Secret "${name}" must be a string.`);
    env[name] = value;
}

// $GITHUB_STEP_SUMMARY is left out: vitest's github-actions reporter may write to it, and the runner only renders it.
const JOB_ENV_FILES = ['GITHUB_ENV', 'GITHUB_PATH'] as const;
const sizeBefore = new Map<string, number>();
for (const name of JOB_ENV_FILES) {
    const file = process.env[name];
    if (file && fs.existsSync(file)) sizeBefore.set(name, fs.statSync(file).size);
}

const result = spawnSync(command, args, { stdio: 'inherit', env });

const tampered = [...sizeBefore].filter(([name, size]) => fs.statSync(process.env[name]!).size !== size);
for (const [name, size] of tampered) fs.truncateSync(process.env[name]!, size);
if (tampered.length > 0) {
    fail(
        `\`${command}\` tried to change the job environment: something it ran wrote to ` +
            `${tampered.map(([name]) => `$${name}`).join(' and ')}, which would run its code in every later step. ` +
            'The change was dropped. Look for a dependency or test that writes to it.',
    );
}

if (result.error) {
    fail(`Failed to run \`${command}\`: ${result.error.message}`);
}

// Preserve the child's exit code so the step fails exactly when the command does. A child killed
// by a signal reports a null status, which would otherwise be read as success.
process.exit(result.status ?? 1);
