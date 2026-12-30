# Contributing

The package consists of three parts:

- cli located in `bin/`
- test library located in `lib`
- the reusable GitHub workflows consumer repos call, in `.github/workflows/` and `.github/actions/`

## CLI

- `bin/build.ts` actor building
- `bin/git.ts` git wrappers for getting relevant git commits and changed files
- `bin/main.ts` entrypoing
- `bin/run-tests.ts` running the repository's vitest for the `test` command
- `bin/test-report.ts` turning vitest's JSON report into the report `test` prints
- `bin/notify.ts` the `notify` command: what it says about test runs and releases, and its targets (Slack for now)
- `bin/slack.ts` the Slack client

CLI command results use `writeJson` from `bin/output.ts` to write newline-terminated JSON to stdout.
Use the CLI `logger` from `bin/logger.ts` for diagnostics; every level writes to stderr.
ESLint rejects `console.log` throughout the codebase and all direct `console` calls in `bin/`.
The importable library in `lib/` keeps its own diagnostics; CLI log levels apply only to `bin/`.

The CLI's global `--log-level` option accepts `debug`, `info` (default), `warn`, `error`, or `silent`.
It filters diagnostics without affecting command results. Use `logger.debug` for detailed troubleshooting,
`logger.info` for progress, `logger.warn` for recoverable problems, and `logger.error` for failures.

## Test library

- `lib/extend-expect.ts` - custom matchers
- `run-test-result.ts` - `RunTestResult` class that's the output of `run` function
    - wrapper around run endpoints: `logLog`, `getStatistics`, `getDataset`, etc

### Development setup

1. Clone and build `apify-test-tools` repo:

```sh
git clone git@github.com:apify/apify-test-tools.git
cd apify-test-tools
npm i
npm run build
```

`tsconfig.json` checks the library, CLI, tests, and workflow helpers without emitting files.
`npm run build` cleans `dist/` and uses `tsconfig.build.json` to compile only the library and CLI.
The npm `files` allowlist includes that output, its TypeScript sources for source maps, and consumer docs.

For testing purposes, we use `testing-repo-for-github-actions` repo so that we don't mess with the production repos:

```sh
git clone git@github.com:apify-store/testing-repo-for-github-actions.git
```

#### Working on the CLI

To work on the library, run the cli from the root of your testing repo:

```sh
cd /path/to/testing-repo-for-github-actions
npx tsx /path/to/apify-test-tools/bin/main.ts --help
npx tsx /path/to/apify-test-tools/bin/main.ts get-affected-actors --base master
```

Or clone a test repo into `local-clone/` inside this repo and run `npm run start:dev -- <command>`.

#### Working on the library

You need to istall the local version of `apify-test-tools` in your cloned `testing-repo-for-github-actions`:

```sh
npm i -D ../path/to/apify-test-tools
```

You need to run `npm run build` inside `apify-test-tools` repo everytime you want to test your changes in `testing-repo-for-github-actions`.

## Reusable workflows

The `public_`-prefixed workflows are the ones consumer repos call: `public_pr-build-test`,
`public_platform-tests`, `public_push-build-latest`, `public_claude`, `public_review` and `public_stale-issues`.
They live here because they call this package's CLI, so a change to both is one PR. GitHub only reads workflow files at the top level of
`.github/workflows`, so they sit next to this repo's own CI, and the prefix is what separates the
two: `public_` is the API other repos depend on, `_` is internal plumbing, and `on_`/`manual_` are
this repo's own triggers.

A `public_` filename is part of the contract — it is baked into every consumer's `uses:` line, so
renaming one is a breaking change that needs a major tag bump, not a tidy-up.

The tag is not semver, so `git-cliff` would abort on it. It is skipped only because
`apify/actions`' cliff.toml sets `tag_pattern = "v[0-9]+\."` — a release failing with
`Semver error: unexpected character` means that pattern changed, not that anything here is wrong.
The action's "Nothing to release" guard resolves to this tag and never fires, so an empty stable
release fails at `npm publish` instead of erroring cleanly.

Consumers pin `@workflows-v1`, not `@master`. See [Versioning and releases](#versioning-and-releases) below.

- `npm test` covers the bundle without network (`test/bundle/`). `npm run test:e2e` runs it against
  dummy Actors in an isolated sandbox account (`test/e2e/`) and skips itself unless
  `E2E_TEST_APIFY_TOKEN_DBYPODOIHUZABNQTR` is set. CI passes that secret only to the `E2E tests` job.
  The git `build` and release pipeline tests clone
  [testing-repo-for-github-actions](https://github.com/apify-store/testing-repo-for-github-actions) and
  use its `e2e/base` and `e2e/feature` branches as fixtures, so never rebase or delete those.

`npm run lint` and `actionlint` (via the `Code checks` workflow) both gate master, so run them before
pushing workflow changes.

The reusable workflows load the composite actions with `uses: $/.github/actions/setup` (and
`$/.github/actions/install-dependencies`, `$/.github/actions/humanize-duty`, `$/.github/actions/failure-signatures`), never
`apify/apify-test-tools/...@workflows-v1`. `$/` is the
[self-repository syntax](https://github.blog/changelog/2026-07-30-reference-same-repository-actions-with-self-repository-syntax/):
it resolves to this repo at the commit the workflow was called at. A hardcoded tag would hand a caller pinned to an
older SHA, or to a branch, the action and CLI from the tag instead of from the commit they asked for.

`public_review` is the odd one out: it fetches `.github/review-prompt.md` over HTTP at run time, because a
reusable workflow runs with the caller's repo checked out and never gets its own. With `prompt-ref` left empty it
fetches from `job.workflow_repository` at `job.workflow_sha`, the commit the workflow itself came from, so the
instructions always match the workflow.

## Versioning and releases

The npm package is `@apify/test-tools`; `publishConfig.access` keeps it public.
`manual_publish_to_npm.yaml` publishes it with npm trusted publishing (OIDC), so no npm token is involved.

The workflows and the npm package live in one repo but ship on their own schedules:

| What                                         | Consumers get it through                    | Ships when              |
| -------------------------------------------- | ------------------------------------------- | ----------------------- |
| the workflows and the CLI they call          | the `@workflows-v1` tag in `uses:`          | every master push       |
| the lib (`testActor`, `describe`, matchers…) | `@apify/test-tools` in their `package.json` | a stable release on npm |

The CLI is bundled with its dependencies into `.github/cli/apify-test-tools.mjs` (`npm run bundle`, run by the
pre-commit hook and checked in CI), and the setup action runs it from there. Nothing is installed for it, so a tag is
a complete statement: these workflows and this CLI, with the exact dependency versions from `package-lock.json` at
that commit. The consumer's own `node_modules` is left alone, so their tests keep the lib version they locked.

- **Workflow or CLI change** — merge it. `workflows-v1` moves once checks and tests pass, and it goes live. No
  release needed, even when a workflow starts using a new CLI feature: both are in the same commit.
- **Lib change** — merge it, then cut a release when you want it out. Consumers pick it up when they update
  `@apify/test-tools`.

The CLI and the lib in one job can be different versions, so the formats between them are a contract: the
`ACTOR_BUILDS` JSON that `build` writes and the lib reads, and the vitest JSON report (with the run each test started on its `meta`) that `test` reads. Add
fields freely; renaming or removing one needs a new major tag. When the lib starts depending on a field, raise
`OLDEST_SUPPORTED_LIB_VERSION` (below) to the lib version that first reads it.

For a field the CLI should only send to a lib that understands it, list a feature under `apify-test-tools.libFeatures`
in `package.json` instead, and have the CLI check it with `installedLibsHaveFeature` (`bin/lib-compat.ts`). No release
number to guess, and older libs keep working. `waits-for-unfinished-builds` is one: `test` passes builds that are still
running only to a lib that waits for them, and waits for them itself otherwise.

**The CLI works with every lib version from `OLDEST_SUPPORTED_LIB_VERSION` up** (`bin/lib-compat.ts`). An
older lib may read the contract differently, and a mismatch skips every test while the run still
passes, so `test` refuses a repository whose installed lib is older. Raising the version breaks the callers still on
the older lib, so it goes with a new major workflows tag. `test/bundle/old-libs.test.ts` checks the bundled `test`
refuses an older lib and runs the oldest supported one.

`workflows-v1` moving on every master push means `@workflows-v1` is as live as `@master` — there's no staging
step. What the tag buys you is a `workflows-v2` for breaking workflow changes, so repos migrate one at a time instead
of all at once, and a way to roll back by pointing the tag at an earlier commit (**Move major version tag**
workflow). Bump `MAJOR_TAG` in `.github/workflows/_move_major_tag.yaml` to cut the next major; the old tag then
freezes where it is and keeps working, CLI included, since the bundle is part of the frozen commit.

The tag tracks the **workflows'** contract, not the npm package version. They move independently on purpose: bump it
when a workflow breaks its callers, not when the package does. The usage examples in the workflows, README and docs repeat the tag
literally, so update them by hand when you bump it.

## Testing workflow changes

- Point [testing-repo-for-github-actions](https://github.com/apify-store/testing-repo-for-github-actions) at your
  branch (`uses: ...@your-branch`). It has real attached Actors and tests. The workflows load the composite actions
  with `$/` and the branch carries its own CLI and workflow script bundles, so one branch tests the workflows, the
  actions and the CLI together, with nothing to repoint.
- Make sure the shell code actually works on your laptop first.
- After merging, watch the workflow on a real project before moving on.

## How the workflows scope secrets

The public side of this is the [Secrets](./docs/workflows.md#secrets) table.

The Actor tokens are the one set that cannot be listed in the workflow, because each Actor names its own tokens via
`buildTokenEnvVar` (build) and `testTokenEnvVar` (tests) in
`apify-test-tools.config.json`, and a reusable workflow only accepts secrets it declares by name. Callers pack them into
the `CONFIG_SECRETS` secret, the only place the tokens are read from: `secrets: inherit` doesn't pass them. Those steps
pass `CONFIG_SECRETS` in the env var of the same name and run the command through
`.github/scripts/run-with-apify-tokens.mjs --tokens build|test`, bundled from `workflow-scripts-src/`, which reads the
token names with the CLI's own config parser, so it resolves them exactly the way the command that uses them does:

```yaml
- name: Build
  shell: bash
  env:
      CONFIG_SECRETS: ${{ secrets.CONFIG_SECRETS }}
  run: |
      jq '{ actors: (.functionallyChangedActors + .testChangedActors) }' affected.json \
        | node "${{ steps.setup.outputs.scripts-path }}/run-with-apify-tokens.mjs" --tokens build \
          apify-test-tools build --version-number 0.99
```

The wrapper passes only the tokens the config declares and drops `CONFIG_SECRETS`, so neither the CLI nor anything under
`node_modules` sees the blob, nor any other secret of the workflow. Nothing is written to `$GITHUB_ENV`, so the tokens
stay inside that one command rather than leaking into later steps. Reading the config with `apify-test-tools`' own
parser means the two can't drift, and a secret that merely looks like an Actor token is not passed just because of its
name.

The test step runs the repo's test code and its whole import graph, so it gets the test tokens only. The config has to
name them: `testTokenEnvVar` has no default, so each repo chooses whether its tests hold the full-permission Actor
token, which server interface tests on a PR build need, or a scoped token that can only run its Actors.

A token the config declares but the repo hasn't set is a warning, not a failure: a repo can carry an Actor whose
token isn't configured and still build fine as long as that Actor never changes, and `apify-test-tools` raises a
precise error naming the Actor at the point it actually needs the token.

The runner masks a secret by its exact value, so it only knows `CONFIG_SECRETS` as a whole blob. The setup action
runs `.github/scripts/mask-config-secrets.sh` first, which registers each value inside it with `::add-mask::`, so a
token taken out of the blob is masked too.

`scripts-path` comes from the setup action (give the step `id: setup`) and points at this repo's `.github/scripts/`
directory inside the runner's action checkout, so workflows can run these helpers without checking this repo out
again. The caller's workspace holds the caller's repo, not this one.

Two tidier-looking alternatives don't work, so don't reach for them:

- **Exporting to `$GITHUB_ENV`** would let the steps call the CLI directly with no wrapper, but `$GITHUB_ENV`
  applies to every later step in the job. In `pr-build-test` the test step runs after the build, so it would
  inherit build tokens it has no use for when the config gives the tests their own.
- **Returning the tokens as a step output** would be scoped correctly, but the runner refuses to set an output whose
  value contains a registered secret. It logs `Skip output <name> since it may contain secret` and leaves the output
  empty, so anything reading it downstream gets nothing.

The `unitTest` job runs static checks and needs `NPM_TOKEN` only. No job runs `npm ci` or `pnpm install` with Apify
or Slack credentials in scope, so a postinstall script in the dependency tree cannot read them.
