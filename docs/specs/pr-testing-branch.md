# Spec: Build PRs from a fixed `pr-testing` branch

Status: draft

## Problem

`public_pr-build-test.yaml` builds each PR into version `0.99`. To do that, `build` calls `actorClient.version('0.99').update({ gitRepoUrl: '<repo>#<pr-branch>[:folder]' })` before `actorClient.build('0.99')` (`bin/build.ts`, `createVersionAndBuild`). Changing a version's source needs Actor **write** permission, so every repo hands its CI an Apify token that can change Actor settings, versions, env vars and build tags.

The master workflow does the same for the default version. It also rewrites `gitRepoUrl`, even though the URL is already `#master`.

## Proposal

Every version that CI builds points at a fixed branch, set once and never changed by CI:

| Version          | Source                       | Who moves the branch                            |
| ---------------- | ---------------------------- | ----------------------------------------------- |
| default (prod)   | `<repo>#master[:folder]`     | merges, as today                                |
| `0.99` (testing) | `<repo>#pr-testing[:folder]` | the PR workflow, which copies the PR code there |

CI only starts builds. Every Apify token CI uses needs just the Actor **BUILD** permission, plus reading the Actor and its builds. That covers `delete-old-builds` too. No CI token can change Actor settings any more.

Builds still come from GitHub, the same way prod builds do.

## The PR job, step by step

```
checkout (persist-credentials: false)
publish to pr-testing (acquire lock + push)    <- the only step with GITHUB_TOKEN, before any PR code runs
install dependencies (npm ci / pnpm install)
find affected Actors
Build 0.99 (holds pr-testing)                  <- Apify BUILD token; the lock is released when this step ends
test                                           <- tests run on build IDs, so they don't need the lock
store last validated commit
```

## 1. GitHub token: passed explicitly, to one step

Yes, the token reaches only the step we pass it to:

- `actions/checkout` runs with `persist-credentials: false`, so the token isn't written to `.git/config`.
- `GITHUB_TOKEN` isn't in a step's environment unless we put it there. The publish step gets it with `env: GH_TOKEN: ${{ github.token }}`, and no other step does.

**The publish step must run before anything from the PR's dependency tree.** Once `npm ci` has run, a postinstall script can take over every later step in the job, with no token in sight:

- `$GITHUB_ENV` can set `LD_PRELOAD`, `NODE_OPTIONS` or `GIT_*` variables.
- `$GITHUB_PATH` can put a fake `git` or `gh` first.
- `.git/hooks/pre-push` runs on `git push`.

That's why publishing comes before installing, and why the lock is released without a token (see 2). The setup action `checkout-restore-dependencies` gets an optional publish step between checkout and install, with the token as an explicit input.

Permissions the caller grants to the job that calls the reusable workflow:

- `contents: write`, to push `pr-testing`;
- `actions: read`, for the lock.

Fork PRs get no secrets and a read-only token, as today, so they can't publish. Their platform tests are already skipped.

## 2. Lock

Two PRs can't use `pr-testing` at once. If PR B pushes before PR A's build has cloned the repo, A's build contains B's code. The race exists today too, between `version.update` and `build`.

**The tip of `pr-testing` is the lock.** Each commit the PR workflow pushes there carries the run that pushed it:

```
pr-testing: org/repo#123 @ 3f2a9c1

PR-Head: 3f2a9c1...
Run: 1234567890/1
```

`Run` is `<run_id>/<run_attempt>`. The attempt matters: without it, a re-run would see its own earlier commit and wait for itself.

**The lock is held** while that run attempt still has a job whose step `Build 0.99 (holds pr-testing)` hasn't completed:

```
GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt}/jobs   (actions: read)
held = any job that is not completed and has that step with status != completed
```

**To acquire,** loop:

1. `git fetch origin pr-testing`, then read `Run:` from the tip. A missing trailer means free, for example on the commit `setup-test-version` created.
2. If the lock is held, wait 30 s and go back to 1. After 60 min, give up with an error that names the holder's run URL.
3. If it's free, push with `git push --force-with-lease=pr-testing:<tip seen in 1> origin <new>:pr-testing`. This is an atomic compare-and-swap: if another run pushed first, the push is rejected and the loop goes back to 1.

**To release, do nothing.** The lock is free as soon as the holder's Build step finishes: succeeded, failed, skipped or cancelled. A killed runner or a cancelled run ends its job too. So there's:

- no release step,
- no stale-lock timeout, and
- no write token needed after `npm ci`.

The lock is held from the push through dependency install, affected-Actor detection and the Apify builds. That's a few minutes. Tests don't hold it.

The wait is logged as "waiting for pr-testing, held by <run URL>", so a slow check explains itself.

`GITHUB_TOKEN` allows 1,000 API requests per hour per repo. One request every 30 s is 120 per hour for each waiting run.

## 3. Workflow files: strip `.github` from `pr-testing`

GitHub refuses a push from `GITHUB_TOKEN` that changes `.github/workflows/*`, because that token can't get the `workflows` permission.

Two passes wouldn't fix this. The check looks at what the push changes on `pr-testing`, and `pr-testing` jumps between unrelated PRs all the time:

- PR A was based on master from before a workflow change.
- PR B is based on master from after it.
- Publishing B then "changes workflows", even though B never touched them.

Any pair of PRs whose `.github/workflows` differ would hit this, so it would come and go at random.

The fix: the commit pushed to `pr-testing` is the PR head's tree with `.github/` removed, and its parent is the previous `pr-testing` tip. The workflow files on `pr-testing` then never change, so the refusal can't happen. Actor builds don't read `.github/`.

```bash
export GIT_INDEX_FILE="$RUNNER_TEMP/pr-testing.index"
git read-tree HEAD
git rm -r -q --cached --ignore-unmatch .github
tree=$(git write-tree)
commit=$(git commit-tree "$tree" -p "$prev_tip" -m "$message")   # message as in 2
```

Pushes made with `GITHUB_TOKEN` don't trigger `on: push` workflows, so `pr-testing` doesn't run anything by itself.

## 4. One-off setup: `apify-test-tools setup-test-version`

A human runs this locally with a token that has write. It's idempotent, has `--dry-run`, and covers every Actor in the config:

- Creates or updates `0.99` with:
    - `sourceType: GIT_REPO`;
    - `gitRepoUrl: <origin>#pr-testing[:folder]`, where the repo is checked against the default version's, like `assertRepoUrlMatchesDefaultVersion` does today;
    - an **explicit build tag** `pr-testing`. The command refuses the Actor's default build tag: if `0.99` ever carried `latest`, PR code would go to users.
- Copies env vars from the default version. The API redacts secret values, so the command creates secret variables with placeholder values and lists them for the human to fill in through the Console. The `require-env-vars-in-sync` check keeps catching drift afterwards.
- Checks that the default version points at `<origin>#<default branch>[:folder]` and fixes it if it doesn't, so master's CI can build without write too.
- Creates `pr-testing` if it's missing, as the stripped default-branch commit.

Most Actors already have a `0.99` pointing at whichever PR branch was tested last, so for them this is a repoint.

Re-run it when:

- an Actor is added, or
- an Actor moves folders.

CI catches both cases (see 5).

## 5. CLI: `build` stops updating versions

`build` no longer calls `version.update`. Before it starts a build, it checks the version, and fails with "run `setup-test-version`" if:

- the version doesn't exist;
- its `gitRepoUrl` isn't the expected `<origin>#<branch>[:folder]`. The branch is `pr-testing` for `0.99` (`--source-branch`, name to be decided) and the checked-out default branch for `default`;
- for `0.99`, its build tag is the Actor's default build tag.

Other `build` behaviour:

- The env var sync check stays as it is.
- In the PR flow, `build` checks that the tip of `pr-testing` has the `PR-Head` of the commit being tested. This is a cheap guard against lock bugs and manual pushes.
- The PR flow no longer needs `getCurrentBranch`, so a detached HEAD works.

Nothing else changes:

- stored builds in `pr-builds.json`;
- reusing default builds;
- `get-affected-actors`.

Builds are immutable, so reusing them stays safe.

`build-from-local` still updates `0.98`, which needs write. It's a local command run with a developer's own token, so that's fine.

## 6. Tokens

Every Apify token CI uses becomes a BUILD-only scoped token. `CONFIG_SECRETS` maps token names to values in the caller, so `apify-test-tools.config.json` doesn't change; each repo only swaps the secret values.

## 7. Smaller items

- **Rulesets:** `pr-testing` needs an exception wherever a ruleset covers all branches, for example to block force pushes or require PRs. `GITHUB_TOKEN` can't bypass a ruleset otherwise.
- **Stale-branch cleanup** must skip `pr-testing`.
- **GitHub UI:** collaborators may see a "pr-testing had recent pushes — Compare & pull request" banner. It's cosmetic.
- **Dependabot PRs** run with a read-only token by default. The `permissions:` key in the caller can raise it, but check that in the spike.
- **Private repos:** Apify reads `pr-testing` with the same deploy key it uses today.

## Rollout

1. **Spike** in one test repo:
    - a BUILD-only token can build and run `delete-old-builds`;
    - the lock works with two PRs started together and with a cancelled run;
    - the stripped commit builds the same as the PR branch.
2. **CLI:** add `setup-test-version` and change `build` to never update, with unit tests for the URL, build tag and trailer checks.
3. **Workflows:** add an opt-in input, `pr-testing-branch: ''`. Empty keeps today's behaviour. The master workflow needs no input: once `setup-test-version` has run, the URL check passes.
4. **Migrate the repos one by one:**
    1. Run `setup-test-version`.
    2. Swap to BUILD-only tokens.
    3. Grant `contents: write` and `actions: read` in the caller.
    4. Add the ruleset exception.
5. **Make the new flow the default** in the next major release and remove the version-updating path.

## Open questions

- Are a 60 min lock wait limit and a 30 s poll right?
- What should the `--source-branch` flag be called?
