# Vitest library API

```ts
import { describe, testActor, testServerInterfaceActor, RunTestResult, ExpectStatic } from '@apify/test-tools';
```

Requires `vitest` 5 or later as a peer dependency.

The types of these options are exported too, for helpers of your own:

```ts
import type {
    ActorTestOptions,
    CrawlerStatistics,
    Dataset,
    Interval,
    RunOptions,
    RunStatus,
    ToFinishWithOptions,
} from '@apify/test-tools';
```

## Environment variables

The library reads `ACTOR_BUILDS` when a test file loads: a JSON array of the Actors to test. A test runs only when its
Actor is listed there. [`test`](cli.md#running-tests-test) sets it from its input. Without any Actors, every
`describe` block is skipped, so a plain `npm test` is unaffected. A value that isn't a JSON array fails the test file.

```json
[
    {
        "actorFullName": "john.doe/my-actor",
        "buildId": "...",
        "buildNumber": "1.2.3",
        "testTokenEnvVar": "APIFY_TOKEN_JOHN_DOE"
    }
]
```

| Field             | Description                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------------- |
| `actorFullName`   | The Actor's full name, `owner/name`. Tests are matched to entries by it                           |
| `buildNumber`     | The build to test. Without it, the Actor's tests run on its default build                         |
| `buildId`         | The build whose input schema [`prefilledInput`](#runoptions) reads. Without it, the default build |
| `testTokenEnvVar` | Name of the environment variable holding the token the Actor's tests run with                     |
| `finished`        | `false` for a build that was still running, see below                                             |

`test` fills in `testTokenEnvVar` from the Actor's `testTokenEnvVar` in `apify-test-tools.config.json`. If an entry has
no `testTokenEnvVar`, or the variable isn't set, that Actor's tests fail. The other Actors' tests still run.

### Builds that are still running (`finished: false`)

An entry with `"finished": false`, as [`build --wait-until docker-build`](cli.md#returning-once-the-docker-builds-start---wait-until-docker-build)
prints them, is a build that was still running when the tests started. Each of that Actor's tests first waits for it,
so the tests of other Actors start right away, and each Actor's tests start as soon as its own build is done:

- Under [`test`](cli.md#running-tests-test), the tests read the build's result from a file `test` writes into the folder
  in `APIFY_TEST_TOOLS_BUILD_STATUS_DIR`. Only `test` asks the platform, however many test files wait.
- Without it, e.g. when you run Vitest yourself, each test file asks the platform once, with the Actor's test token.

The wait is once per Actor and test file. If the build doesn't succeed, every test of the Actor fails with its status,
retries included. A test's `timeout` starts once the build has succeeded, so the wait doesn't eat into it; it waits
up to 60 minutes for the build.

## `getAffectedActors()`

Read the current `ACTOR_BUILDS` value to see which Actors the CLI selected for testing. The result is an empty array
when the variable is unset or empty. Each entry has an `actorFullName` and may include `buildId`, `buildNumber`,
`testTokenEnvVar` and `finished`. Invalid JSON or an invalid entry (such as a name outside the `owner/name` format) throws an error.

```ts
import { type ActorBuild, getAffectedActors } from '@apify/test-tools';

const actors: ActorBuild[] = getAffectedActors();
```

## `describe(name, fn, options?)`

Vitest's `describe`, skipped unless `ACTOR_BUILDS` lists at least one Actor. Its tests run concurrently by default. Use
it instead of Vitest's `describe` for platform tests.

## `testActor(actor, testName, fn, options?)`

Registers a test named `<actor>: <testName>`. `actor` is the Actor's full name, `owner/name`, or an
[ad-hoc Actor](#ad-hoc-actors). Given by name, the test runs only when `ACTOR_BUILDS` lists the Actor. Any other
string, such as an Actor ID, throws, so the test file fails to load instead of the test being skipped without a word.

`fn` gets the Vitest test context with:

- `expect`, extended with the [custom matchers](#custom-matchers).
- `runTask`, which runs a [saved Task](#runtasktaskid-options) for this Actor.
- `run`, which runs the Actor, see [`run(options)`](#runoptions).
- `apifyClient`, an `ApifyClient` with the Actor's test token, e.g. to read storages the run left elsewhere. Use it
  rather than a client of your own, whose token may not see the runs.

> [!WARNING]
> `run` and `runTask` try to grant anyone with the run ID read access to the **entire run**, including its
> input, logs and default storages. Before running tests, check all inputs, including saved Task inputs,
> for sensitive data. Consider marking fields that handle sensitive data as secret inputs in the Actor's
> input schema to keep their values out of the shared input. Avoid logging or storing those values in plain text.

`expect` is soft: a failed assertion marks the test as failed, but the test continues, so one run reports every failed
check. Use `expect.hard(...)` for an assertion that must stop the test, e.g. before indexing into a list that may be
empty.

```ts
import { describe, testActor } from '@apify/test-tools';

describe('my-actor', () => {
    testActor('john.doe/my-actor', 'first test', async ({ expect, run }) => {
        const runResult = await run({ input });

        // your checks
    });

    testActor('john.doe/my-actor', 'second test', async ({ expect, run }) => {
        const runResult = await run({ input });

        // your checks
    });
});
```

### Test options

The fourth argument takes Vitest's test options. These defaults differ from Vitest's:

| Option       | Default |
| ------------ | ------- |
| `timeout`    | 1 hour  |
| `retry`      | `1`     |
| `concurrent` | `true`  |

```ts
testActor(
    'john.doe/my-actor',
    'slow test',
    async ({ expect, run }) => {
        const runResult = await run({ input });
        await expect(runResult).toFinishWith({ datasetItemCount: 100 });
    },
    {
        timeout: 2 * 60 * 60 * 1000, // 2 hours
        retry: 3,
    },
);
```

### `run(options)`

Starts the Actor, waits for the run to finish, and returns a [`RunTestResult`](#runtestresult). It runs the
`buildNumber` that `ACTOR_BUILDS` lists for the Actor, or its default build without one. It then waits 20 seconds for
the run's dataset and statistics to sync, since the platform is eventually consistent. The run's Console link is added
to the test as a Vitest annotation.

| Option           | Description                                                                                                                                                                                                                                                     |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `input`          | Actor input                                                                                                                                                                                                                                                     |
| `prefilledInput` | When `true`, `input` is merged on top of the prefilled values from the input schema of the build under test                                                                                                                                                     |
| `options`        | [Actor call options](https://docs.apify.com/api/client/js/reference/interface/ActorCallOptions), such as `memory`. `timeout` is in seconds and defaults to the Actor's default run timeout, capped at 59 minutes for positive values. Zero means no run timeout |
| `runId`          | Don't start a run. Return this existing run instead, without the 20-second wait. Every other option is ignored                                                                                                                                                  |

#### Using prefilled input

```ts
testActor('john.doe/my-actor', 'with prefilled input', async ({ expect, run }) => {
    const runResult = await run({
        prefilledInput: true,
        input: { maxItems: 10 }, // merged on top of the prefilled input
    });
    await expect(runResult).toFinishWith({ datasetItemCount: 10 });
});
```

#### Testing an existing run

Useful for iterating on a test's checks without waiting for a new run:

```ts
testActor('john.doe/my-actor', 'validate existing run', async ({ expect, run }) => {
    const runResult = await run({ runId: 'some-run-id' });
    await expect(runResult).toFinishWith({ datasetItemCount: 100 });
});
```

### `runTask(taskId, options?)`

The test token must have access to the Task. Before starting it, `runTask` checks that the Task belongs to the
Actor under test. The test's `buildNumber` overrides the Task's saved build for this run only. Without a build
number, the Task keeps its saved build setting.

```ts
testActor('myteam/web-scraper', 'scrapes a smaller sample', async ({ runTask, expect }) => {
    const result = await runTask('myTaskId', { input: { maxPagesPerCrawl: 5 } });
    await expect(result).toFinishWith({ datasetItemCount: { min: 1 } });
});
```

Each top-level key in `input` replaces its entire saved value, including objects and arrays. Omitted keys keep
their saved values. Pass Task call options such as `memory` or `timeout` under `options`. By default, `runTask`
uses the saved Task timeout or falls back to the Actor timeout. Both `run` and `runTask` cap positive inherited
timeouts at 59 minutes. An explicit `options.timeout` overrides that cap. Zero means no run timeout, even when
inherited, so the run can continue after Vitest times out.

Like `run`, this returns a [`RunTestResult`](#runtestresult). Passing `runId` reuses an existing run and skips
Actor and Task lookup.

## `testServerInterfaceActor(actorFullName, testName, fn, options?)`

Like `testActor`, for an Actor's server interface (formerly standby mode). Instead of `run`, `fn` gets
`fetchServer(path, init?)`. It gets `expect` and `apifyClient` as in `testActor`. The test fails if the Actor has no
server interface.

`fetchServer` is [`fetch`](https://developer.mozilla.org/en-US/docs/Web/API/Window/fetch) for the Actor's server
interface:

- `path` is appended to the server interface's URL and can include a query string, e.g. `/search?q=shoes`. It defaults
  to `/`.
- `init` takes the same options as `fetch`: `method`, `headers`, `body`, `signal`, and the rest.
- It returns the `Response`, and doesn't throw on an error status.

It adds two headers, unless `init` sets them:

- `Authorization` with the Actor's test token.
- `X-Actor-Build` with the `buildNumber` that `ACTOR_BUILDS` lists for the Actor, e.g. the build of a PR. Without one,
  as in scheduled tests on the default build, it sends no `X-Actor-Build`, and the platform serves the Actor's
  configured server interface build. A test that sets its own `X-Actor-Build` runs against that build instead.

**Server interface tests need a full-permission test token.** Only the Actor's owner, or an account with write access
to it, can select a build with `X-Actor-Build`, and a scoped token can't get write access to an Actor on its own. Point
the Actor's `testTokenEnvVar` at a full-permission token of such an account, e.g. the same token as its
`buildTokenEnvVar`, or its tests fail on a PR. See [Token permissions](../README.md#token-permissions).

```ts
import { describe, testServerInterfaceActor } from '@apify/test-tools';

describe('server interface tests', () => {
    testServerInterfaceActor('john.doe/my-actor', 'search request', async ({ expect, fetchServer }) => {
        const response = await fetchServer('/search?limit=10', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: 'test' }),
        });

        // With the response text as the message, a wrong status shows what came back
        expect(response.status, await response.clone().text()).toBe(200);
        const data = await response.json();
        expect(data.results).toBeNonEmptyArray();
    });

    testServerInterfaceActor('john.doe/my-actor', 'health check', async ({ expect, fetchServer }) => {
        const response = await fetchServer('/health');
        expect(response.ok).toBe(true);
    });
});
```

## `RunTestResult`

What `run` returns. Each method fetches its data on the first call and reuses it afterwards, so you can call them
freely.

| Member                     | Returns                                                                                                                      |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `id`                       | The run ID                                                                                                                   |
| `status`                   | The run status when it finished                                                                                              |
| `getDataset<T>()`          | `{ items: T[] }`, every item of the default dataset                                                                          |
| `getLog()`                 | The run log as a string                                                                                                      |
| `getStatistics(keys?)`     | The crawler statistics, summed over every crawler, or `undefined` without any. See [Crawler statistics](#crawler-statistics) |
| `getInput<T>()`            | The `INPUT` record of the default key-value store                                                                            |
| `getKeyValueStoreClient()` | An `apify-client` client for the default key-value store                                                                     |
| `getRunInfo()`             | The run object, fetched again, so it reflects changes made after the run finished                                            |

```ts
testActor('john.doe/my-actor', 'check dataset items', async ({ expect, run }) => {
    const runResult = await run({ input });

    const { items } = await runResult.getDataset();
    expect(items[0].title).toBeNonEmptyString();

    const log = await runResult.getLog();
    expect(log).toContain('Crawl finished');

    const stats = await runResult.getStatistics();
    expect(stats?.requestsFinished).toBeGreaterThan(0);

    const kvs = runResult.getKeyValueStoreClient();
    const record = await kvs.getRecord('OUTPUT');

    const runInfo = await runResult.getRunInfo();
});
```

## `toFinishWith(options)`

Checks the common run properties in one call and reports every failed check at once. Only `datasetItemCount` is
required. `datasetItemCount`, `duration`, `failedRequests`, `requestsRetries`, and each `chargedEventCounts` value take
an exact number or a range: `{ min }`, `{ max }`, or `{ min, max }`, the `Interval` type.

| Option                     | Default                                   | Checks                                                                                                                                                                 |
| -------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `datasetItemCount`         | required                                  | Number of items in the default dataset                                                                                                                                 |
| `status`                   | `'SUCCEEDED'`                             | Run status                                                                                                                                                             |
| `failedRequests`           | `0`                                       | Failed requests in the crawler statistics. **Set it to `null` for an Actor without crawler statistics**, or the check fails                                            |
| `forbiddenLogs`            | `[/\bReferenceError: /, /\bTypeError: /]` | Strings no log line may contain, or regular expressions no log line may match. A failure quotes up to three offending lines. `[]` turns the check off                  |
| `duration`                 | not checked                               | Run duration in milliseconds                                                                                                                                           |
| `requestsRetries`          | not checked                               | Request retries over all requests, from the crawler statistics                                                                                                         |
| `maxRetriesPerRequest`     | not checked                               | A number: the most retries any single request may have needed, from the crawler statistics                                                                             |
| `chargedEventCounts`       | not checked                               | Pay-per-event counts by event name. Only the listed events are checked, and an event that was never charged counts as `0`                                              |
| `strictChargedEventCounts` | `false`                                   | With `chargedEventCounts`, also fail on any charged event it doesn't list                                                                                              |
| `statisticsKeys`           | every crawler's                           | The key-value store record, or records, with the crawler statistics. By default, every record starting with `SDK_CRAWLER_STATISTICS_` or `CRAWLEE_CRAWLER_STATISTICS_` |

`duration`, `failedRequests`, `requestsRetries`, and `maxRetriesPerRequest` take `null` to skip the check.

The default `forbiddenLogs` match a `ReferenceError` or `TypeError` as JavaScript prints one (`TypeError: <message>`),
not the word in prose or in a longer name. Your own `forbiddenLogs` replace the defaults.

### Crawler statistics

`failedRequests`, `requestsRetries`, and `maxRetriesPerRequest` read the crawler statistics. A Crawlee crawler persists
them in the record `SDK_CRAWLER_STATISTICS_<id>` or `CRAWLEE_CRAWLER_STATISTICS_<id>`, where `<id>` is `0` for a run's
first crawler, or the ID its statistics were given. By default, the checks sum every such record of the run, found by
listing the first 1,000 keys under each prefix. A run with several crawlers, e.g. an adaptive crawler, needs no
setting. Set `statisticsKeys` to read only some records, e.g. one crawler's out of several. If a record it names
doesn't exist, those checks fail.

`runResult.getStatistics(keys?)` reads the same records: every crawler's by default, or only the `keys` given (a string
or an array). It returns the counters summed across them: `requestsFinished`, `requestsFailed`, `requestsRetries`,
`requestRetryHistogram`, `maxRetriesPerRequest`, `requestTotalFinishedDurationMillis`, and
`requestTotalFailedDurationMillis`, plus `keys`, the records it summed. It returns `undefined` when the run has no
statistics record, and throws a `MissingStatisticsError` when a key you gave doesn't exist. To read a record's other
fields, like its timestamps, use `getKeyValueStoreClient()`.

**An Actor without crawler statistics, such as one without a Crawlee crawler, must set `failedRequests: null`.**
`failedRequests` is checked by default, and a run without any statistics record fails it with
`got no statistics record SDK_CRAWLER_STATISTICS_* or CRAWLEE_CRAWLER_STATISTICS_*`. With `null`, and no other check
that needs them, the statistics aren't read at all:

```ts
await expect(runResult).toFinishWith({ datasetItemCount: 1, failedRequests: null });
```

```ts
await expect(runResult).toFinishWith({
    datasetItemCount: { min: 80, max: 120 },
    duration: { max: 30 * 60 * 1000 },
    // Only the first crawler's statistics, instead of every crawler's
    statisticsKeys: 'SDK_CRAWLER_STATISTICS_0',
    chargedEventCounts: {
        'actor-start': 1,
        'place-scraped': { min: 80, max: 120 },
    },
    strictChargedEventCounts: true,
});
```

## Custom matchers

`expect` in `testActor` and `testServerInterfaceActor` is extended with:

- `toBeArray()`, `toBeEmptyArray()`, `toBeNonEmptyArray()`
- `toBeString()`, `toBeNonEmptyString()`, `toStartWith(prefix)`
- `toBeNumber()`, `toBeWholeNumber()`, `toBeWithinRange(min, max)` (inclusive)
- `toBeBoolean()`, `toBeTrue()`, `toBeFalse()`
- `toBeObject()`, `toBeNonEmptyObject()`
- [`toFinishWith(options)`](#tofinishwithoptions)

Pass a message as the second argument of `expect` to say what failed:

```ts
expect(place.title, `London Eye's title`).toEqual('lastminute.com London Eye');
```

### Custom validation functions

Put shared checks in your own functions, e.g. in `test/platform/utils.ts`, and pass them `expect`. Type it as
`ExpectStatic` so the custom matchers type-check:

```ts
import { ExpectStatic } from '@apify/test-tools';

export const validateItem = (expect: ExpectStatic, item: any) => {
    expect(item.title, 'Item title').toBeString();
};
```

## Running tests locally

Run every command from the root of the Actor repository.

**Against the current default builds.** Enough when you only change the tests. List the Actors with
[`get-actor-configs`](cli.md#listing-actors-get-actor-configs), all of them or a few with `--actors`, and pass them to
[`test`](cli.md#running-tests-test), which tests each on its default build:

```bash
npx @apify/test-tools get-actor-configs --actors john.doe/my-actor | APIFY_TOKEN_JOHN_DOE=<token> npx @apify/test-tools test
```

This also runs tests that reuse an existing run with [`runId`](#testing-an-existing-run), as long as their Actor is
listed.

**Against builds of your changes.** Build the Actors from local files with
[`build-from-local`](cli.md#build-from-local-source-build-from-local), or from a pushed branch with
[`build`](cli.md#building-actors-build), and pass the output to `test`. You can change the tests and re-run them
against the same builds.

```bash
APIFY_TOKEN_JOHN_DOE=<token> npx @apify/test-tools build-from-local --actors john.doe/my-actor > builds.json

APIFY_TOKEN_JOHN_DOE=<token> npx @apify/test-tools test < builds.json
```

To run only some test files, pass `--test-files-glob` to `test`. `test` rejects any other flag, so to filter tests by
name with Vitest's `-t`, run Vitest directly. Set `ACTOR_BUILDS` yourself then, with each Actor's `testTokenEnvVar`,
which `test` would otherwise add:

```bash
ACTOR_BUILDS='[{"actorFullName":"john.doe/my-actor","testTokenEnvVar":"APIFY_TOKEN_JOHN_DOE"}]' \
    APIFY_TOKEN_JOHN_DOE=<token> npx vitest run test/platform -t 'first test'
```

See [Running locally](cli.md#running-locally) for the full flow.

## Ad-hoc Actors

`testActor` also takes an Actor that is not in `apify-test-tools.config.json` and doesn't exist on the platform yet.
A library (an SDK, a crawler framework, a shared tools package) has no Actors of its own: its tests define them
from files in the repository, pinned to the library build under test.

```ts
// vitest.config.ts: packs the library once per run, outside vitest's worker context
export default defineConfig({ test: { globalSetup: ['./test/e2e/global-setup.ts'] } });

// test/e2e/global-setup.ts
import { pack } from '@apify/test-tools/ad-hoc';
export default async function setup(project: TestProject) {
    project.provide('packs', await pack(process.cwd(), '/tmp/packs')); // `{ recursive: true }` for a workspace
}

// test/e2e/hello-world.test.ts
import { defineActor, testActor } from '@apify/test-tools';
import { ActorSource, inlineMain } from '@apify/test-tools/ad-hoc';

// The Actor's code: a real function of the test file, type-checked and linted like the rest. It's shipped by
// reading it from disk, so it must be self-contained: `await import()` for dependencies, no outer-scope references.
export const main = async () => {
    const { Actor } = await import('apify');
    await Actor.init();
    await Actor.pushData({ hello: 'world' });
    await Actor.exit();
};

const actor = defineActor('my-sdk-e2e-hello-world', {
    source: ActorSource.dirs('test/e2e/actor-base')
        .with(inlineMain(import.meta.filename, main))
        .pin(inject('packs')),
    token: process.env.MY_SDK_E2E_APIFY_TOKEN,
});

testActor(actor, 'pushes data', async ({ expect, run }) => {
    const result = await run();

    // No crawler, so no crawler statistics to check
    await expect(result).toFinishWith({ datasetItemCount: 1, failedRequests: null });
    expect((await result.getDataset()).items).toEqual([{ hello: 'world' }]);
});
```

An ad-hoc Actor differs from one given by name in three ways:

- Its tests always run, they don't wait for the Actor to be listed in `ACTOR_BUILDS`.
- The first `run` builds it, the way [`build-from-local`](cli.md#build-from-local-source-build-from-local) does:
  the source is zipped, uploaded and built as version `0.98` of the Actor with that name under the account of
  its `token`. The Actor is created the first time and kept afterwards, so its runs stay in the Console.
  Every `run` in the process uses that one build. The uploaded zip is deleted as soon as the build is over.
- After the file's tests, its builds older than three days are deleted.

Suites may overlap, e.g. two pull requests testing the same ad-hoc Actors at once. Each upload is stored under a
name derived from its content, a build that started from another suite's upload is detected and repeated, and
memory and permissions are passed with every run rather than read from the Actor. The exception is an Actor's very
first build: two suites creating it at the same moment collide, and one of them fails.

| Export                                                                            | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `defineActor(name, { source, token, memory?, env?, permissions?, syncDelayMs? })` | The Actor for `testActor`. `token` is the Apify token it's built and run with; when it's `undefined`, e.g. an environment variable that isn't set, the Actor's tests fail. `env` becomes secret environment variables of the build, `permissions` is the Actor's permission level (`LIMITED_PERMISSIONS` unless the run must reach storages other than its own). `syncDelayMs` replaces the 20 seconds `run` waits before returning the result; set it to 0 when the tests poll for what they need.                             |
| `buildActor(actor)`                                                               | Builds the ad-hoc Actor now instead of on the first `run` and returns `{ buildId, buildNumber, actorRawId, actorFullName }`, e.g. to set the Actor's pricing in `beforeAll`.                                                                                                                                                                                                                                                                                                                                                    |
| `pack(cwd, destination, { recursive })`                                           | Runs `pnpm pack` (`pnpm -r pack` with `recursive`) and returns `{ name, filename }` per tarball. Vitest-free, so it fits `globalSetup`.                                                                                                                                                                                                                                                                                                                                                                                         |
| `ActorSource.dirs(...dirs)`                                                       | The files under the directories; later directories override earlier ones, so a shared template plus a per-test overlay is one call.                                                                                                                                                                                                                                                                                                                                                                                             |
| `.pin(packs, options?)`                                                           | Adds the tarballs under `packages/` and rewrites `package.json` so both direct and transitive dependencies on those packages resolve to them: `overrides` for npm (default), `pnpm.overrides` with `manager: 'pnpm'`. `only` limits it to some packages.                                                                                                                                                                                                                                                                        |
| `.with(step)`                                                                     | Applies a custom step, a function that gets the files collected so far as a `Map` of path to `Buffer`.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `inlineMain(filename, fn, { path })`                                              | A step that makes `fn`, a top-level function of the test file at `filename` (`import.meta.filename`), the Actor's entry point: written to `path` (default `main.js`) as an ES module that awaits it, transpiled from TypeScript. It must be self-contained — `await import()` for dependencies, nothing from the rest of the file but type-only imports — which is enforced by type-checking the extracted code alone with the project's `tsc` under the nearest `tsconfig.json`; a stray reference fails the test with TS2304. |
| `pollUntil(fn, done, { timeout, interval })`                                      | Re-runs `fn` until `done(value)` or the timeout, for eventually consistent storages.                                                                                                                                                                                                                                                                                                                                                                                                                                            |

The Dockerfile must copy `packages/` before installing: `COPY package*.json ./`, `COPY packages ./packages`, then
`npm install`. With pnpm, install without `--frozen-lockfile`: the overrides change the lockfile.

`pack`, `ActorSource` and `inlineMain` come from `@apify/test-tools/ad-hoc`, which doesn't import vitest and so can
be used in `globalSetup`. `ActorSource` is also what `build-from-local` collects an Actor's files with, so both
routes zip, upload and build the same way.
