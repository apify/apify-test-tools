# Spec: Build PRs from a fixed `pr-testing` branch

Status: draft

## Problem

`public_pr-build-test.yaml` builds each PR into version `0.99`. To do that, `build` calls `actorClient.version('0.99').update({ gitRepoUrl: '<repo>#<pr-branch>[:folder]' })` before `actorClient.build('0.99')` (`bin/build.ts`, `createVersionAndBuild`). Changing a version's source needs Actor **write** permission, so every repo hands the PR workflow an Apify token that can also change Actor settings, versions, env vars and build tags. That workflow is also the one that runs PR code.

## Proposal

Every Actor's `0.99` version points at a fixed branch once, for good: `<repo>#pr-testing[:folder]`. The PR workflow copies the PR's code onto `pr-testing` and starts a build of `0.99`. It never changes the version, so the Apify token only needs to read the Actor and build it.

```
prepare ──► publish ──► build ──┬──► test
(no secrets) (GitHub     (Apify   └──► release-lock
             write)      build             (GitHub write, always())
                         token)
```

## Implications

### 1. Two PRs can't share one branch at the same time (needs a lock)

This is the main new problem. PR A pushes to `pr-testing` and starts its build. If PR B pushes before A's build has cloned the repo, A's build contains B's code and A's tests run against the wrong code. Builds can queue, so the time before the clone isn't bounded.

(The race already exists today, in a smaller window: A updates `0.99` to `#branch-a`, B updates it to `#branch-b`, then A starts its build and gets B's code. The lock fixes both.)

The lock is held from the push until all of the run's builds have finished. Tests run on fixed build IDs, so they don't need the lock.

Options:

- **A. Lock ref via the GitHub API (recommended).** To acquire, create `refs/locks/pr-testing` with `POST /git/refs`. That call is atomic and returns 422 when the ref already exists. The ref points at a commit whose message holds the run URL and a timestamp. Waiters poll every ~15 s. A lock older than 60 min counts as stale and is taken over. To release, delete the ref in a job that runs under `if: always()`.
- **B. A repo-wide `concurrency` group on the build job.** Trivial to set up, but GitHub keeps only one pending job per group: when a third run arrives, the waiting one is **cancelled** and that PR's check fails. That's fine for a repo with few PRs and annoying for a busy monorepo. It could be a first step before A.

As a tripwire against bugs and manual pushes: after the builds finish, check that `pr-testing` still points at this run's commit, and fail if it doesn't.

### 2. GitHub token needs `contents: write` (scope it to one job)

You're right for the PR author: whoever can trigger this workflow with secrets has a branch in the repo, so they can already write. Fork PRs get no secrets and only a read-only token, the same as today.

The risk is code running inside the job: dependencies (postinstall, a compromised package) and the repo's test imports. Today `actions/checkout` keeps the token in `.git/config` (`persist-credentials` defaults to true), so with `contents: write` any later step could push to unprotected branches, move tags or rewrite `pr-testing` under another PR.

Mitigations:

- Put the write token in its own `publish` job that does no checkout and no `npm ci`. It only calls the GitHub API. Every other job keeps `contents: read`.
- Step-level scoping isn't a hard boundary. Any step can poison `$GITHUB_PATH` or `node_modules/.bin` for later steps, so only a job boundary isolates a secret. (This also applies to today's Apify build token, which shares a job with `npm ci`. That's out of scope here, but worth knowing.)
- Callers have to grant `permissions: contents: write` to the job that calls the reusable workflow, because a reusable workflow can't raise its permissions above the caller's. Each job inside the reusable workflow then declares its own narrower `permissions`.

### 3. Pushing workflow files with `GITHUB_TOKEN` may be refused

GitHub refuses a ref update from an app token when it changes `.github/workflows/*` and the token lacks the `workflows` permission, which `GITHUB_TOKEN` can't get. A PR that touches workflows would then fail to publish. **To verify in a spike.**

The fix, which is worth doing either way: `pr-testing` never contains `.github/`. The `publish` job builds a synthetic commit through the Git Data API:

1. Tree = the PR head's tree with `.github` removed.
2. Commit = that tree. The parent is the previous `pr-testing`, and the message has trailers `PR: #123` and `PR-Head: <sha>`.
3. `PATCH /git/refs/heads/pr-testing` with `force: true`.

No checkout is needed. Actor builds don't read `.github/`. The `build` step checks that the `PR-Head` trailer equals the commit it's testing.

Pushes made with `GITHUB_TOKEN` don't trigger `on: push` workflows, so `pr-testing` doesn't set off `public_push-build-latest.yaml`.

### 4. Pre-create `0.99` (a CLI command, not a loose script)

Most Actors already have a `0.99`, pointing at whichever branch was tested last. So this step mostly repoints existing versions, and only sometimes creates new ones.

Proposed: `apify-test-tools setup-test-version [--version-number 0.99] [--branch pr-testing] [--dry-run]`. A human runs it locally with a full-permission token. It's idempotent, so it can be re-run any time. For each Actor in the config, it:

- Creates or updates the version with `sourceType: GIT_REPO` and `gitRepoUrl: <origin>#pr-testing[:folder]`. The URL is checked against the default version's repo, like `assertRepoUrlMatchesDefaultVersion` does today.
- Sets an **explicit build tag** (e.g. `pr-testing`) and refuses to use the Actor's default build tag. If `0.99` ever carried `latest`, every PR build would go to users.
- Copies env vars from the default version. The API redacts secret values, so the command copies plain values, creates secret ones as placeholders, and lists them for the human to fill in through the Console. The existing `require-env-vars-in-sync` check keeps catching drift later.
- Creates the `pr-testing` branch if it's missing, as a stripped commit of the default branch.

Re-running is needed whenever:

- a new Actor is added to the config,
- an Actor moves folders, since `0.99` keeps pointing at the old folder and its build fails, or
- someone repoints `0.99` by hand, for example by running today's `build --version-number 0.99` locally with a full token.

The CI side catches each of these with a clear error, described next.

### 5. `build` gets a build-only mode

`build --version-number 0.99 --source-branch pr-testing` (flag name to be decided):

- Never calls `version.update`.
- Fails with "run `setup-test-version`" when one of these holds:
    - the version is missing,
    - its `gitRepoUrl` isn't `<origin>#pr-testing[:folder]`,
    - its build tag is the default build tag.
- Keeps the env var sync check.
- Checks that `origin/pr-testing` carries the `PR-Head` trailer of the commit being tested.
- Doesn't need `getCurrentBranch`. A detached HEAD is fine.

The rest stays as it is: stored builds in `pr-builds.json`, reusing default builds, and `get-affected-actors`. Builds are immutable, so reusing them is still safe.

### 6. Apify token permissions (to verify first, it's the premise)

The PR build token needs to:

- read the Actor and its versions,
- start a build of a version,
- read a build's status and log.

**Check that Apify scoped tokens can grant build without Actor write.** If building requires write, this whole proposal only buys the race fix.

There's no config change. `CONFIG_SECRETS` maps names to values in the caller, so the PR caller maps `APIFY_TOKEN_MYTEAM` to a new restricted secret, and the master workflow keeps the full one.

The master workflow (`public_push-build-latest.yaml`) still needs a write token, for `build --version-number default` (it updates the version) and for `delete-old-builds`. So this takes the full token out of the workflow that runs PR code, not out of the repo. Possible follow-up: skip `version.update` on master when the URL already matches, so that build is build-only too.

### 7. Smaller items

- **Branch protection and rulesets:** `pr-testing` needs an exception wherever a ruleset covers all branches, for example to block force pushes or require PRs. `GITHUB_TOKEN` can't bypass a ruleset unless GitHub Actions is added as a bypass actor.
- **Stale-branch cleanup** must skip `pr-testing`.
- **GitHub UI noise:** collaborators may see a "pr-testing had recent pushes — Compare & pull request" banner. It's cosmetic.
- **Cancelled runs:** `concurrency: cancel-in-progress` per PR stays. A cancelled run still releases the lock (`if: always()`), and the stale timeout covers a runner that gets killed. Apify builds that were already started keep running. That's harmless, since they're only `0.99` builds.
- **Dependabot PRs** run `pull_request` with a read-only token by default. The `permissions:` key can raise it, but check that this holds in the caller setup.
- **Private repos:** Apify needs read access to `pr-testing` the same way it reads PR branches today (deploy key). Nothing changes.
- **Repos that use apify-test-tools** need two changes: grant `permissions: contents: write`, and switch the PR caller's `CONFIG_SECRETS` to restricted tokens. `docs/workflows.md` needs a new section.

## Rollout

1. **Spike** (in one test repo):
    - Can an Apify scoped token build without Actor write?
    - Is a `GITHUB_TOKEN` ref update with workflow changes refused?
    - Does the Git Data API strip `.github` correctly?
2. **CLI:** add `setup-test-version` and the build-only mode of `build`, with unit tests for the URL, build tag and trailer checks.
3. **Workflow:** add an opt-in input, `pr-testing-branch: ''`. Empty keeps today's behaviour. When set, the workflow uses the jobs above.
4. **Migrate the repos one by one:**
    1. Run `setup-test-version`.
    2. Create the restricted tokens.
    3. Update the caller's `permissions` and `CONFIG_SECRETS`.
    4. Add the ruleset exception.
5. **Make the new flow the default** in the next major release and remove the version-updating path from the PR workflow.

## Alternative considered

**Tarball source at a fixed URL.** `build-from-local` already uploads a zip to the Actor's `actor-<id>-source` key-value store under a fixed key. If the signed record URL stays the same for a fixed key, `0.99` could point at it permanently. The PR flow would then need:

- no GitHub write and no `pr-testing` branch,
- only write access to that one store, which may be a narrower scoped-token permission than Actor write,
- the same lock.

Costs:

- The build differs from the git builds users get, though it goes through the same `.dockerignore` handling.
- `0.98` is taken by local builds, so this needs its own version number.
- It's unverified whether the URL stays the same and whether the scoped permission works per store.

Worth a look in the spike, since it removes implication 2 and 3 entirely.

## Open questions

- What's the lock timeout? 60 min covers the slowest builds, but it's a guess.
- Should a waiting run post a "waiting for the pr-testing lock held by <run URL>" notice, so a slow check is explainable?
- What's the name of the build-only flag?
