# Spec: Build PRs from a fixed `apify-test-tools/pr-testing` branch

The branch is `apify-test-tools/pr-testing`, "pr-testing" for short below. The `apify-test-tools/` prefix says a tool owns it, keeps it apart from the repo's own branches, and lets one ruleset exclusion, `apify-test-tools/**`, cover it.

Status: implemented as an opt-in on `workflows-v1`, see [Opt-in](#opt-in). Default from `workflows-v2`. User docs: [Building from the fixed branch](../workflows.md#building-from-the-fixed-branch-opt-in). `setup-test-version` (section 4) comes in a stacked PR; until then, `0.99` is set up in Apify Console, or pointed at `apify-test-tools/pr-testing` by the first opted-in build that still has a write token.

## Problem

`public_pr-build-test.yaml` builds each PR into version `0.99`. To do that, `build` calls `actorClient.version('0.99').update({ gitRepoUrl: '<repo>#<pr-branch>[:folder]' })` before `actorClient.build('0.99')` (`bin/build.ts`, `createVersionAndBuild`). Changing a version's source needs Actor **write** permission, so every repo hands its CI an Apify token that can change Actor settings, versions, env vars and build tags.

The master workflow does the same for the default version. It also rewrites `gitRepoUrl`, even though the URL is already `#master`.

## Proposal

Every version that CI builds points at a fixed branch, set once and never changed by CI:

| Version          | Source                                        | Who moves the branch                            |
| ---------------- | --------------------------------------------- | ----------------------------------------------- |
| default (prod)   | `<repo>#master[:folder]`                      | merges, as today                                |
| `0.99` (testing) | `<repo>#apify-test-tools/pr-testing[:folder]` | the PR workflow, which copies the PR code there |

CI only starts builds. Every Apify token CI uses needs just the Actor **BUILD** permission, plus reading the Actor and its builds. That covers `delete-old-builds` too. No CI token can change Actor settings any more.

Builds still come from GitHub, the same way prod builds do.

## Opt-in

`@workflows-v1` moves on every master push (see CONTRIBUTING.md, Versioning and releases), so whatever we merge reaches every caller at once. Everything below has to be additive: a caller that changes nothing gets today's behaviour, step for step.

### The switch

There's one switch per repo: a boolean input on `public_pr-build-test.yaml`, plus the permissions to go with it.

```yaml
jobs:
    test:
        # Only needed with use-pr-testing-branch
        permissions:
            contents: write # push apify-test-tools/pr-testing
        uses: apify/apify-test-tools/.github/workflows/public_pr-build-test.yaml@workflows-v1
        with:
            use-pr-testing-branch: true
        secrets:
            CONFIG_SECRETS: ... # can now be BUILD-only tokens
```

The input is a boolean, not a branch name. The branch is always `apify-test-tools/pr-testing`, so a typo or a bad copy-paste can't force-push PR code to `master` with a write token.

| `use-pr-testing-branch`   | `false` (default)                   | `true`                                                                |
| ------------------------- | ----------------------------------- | --------------------------------------------------------------------- |
| checkout                  | as today                            | `persist-credentials: false`                                          |
| `platformBuildFromBranch` | not run                             | publishes and builds, one run at a time, before install               |
| `build` call              | `--version-number 0.99`, as today   | `--version-number 0.99 --source-branch apify-test-tools/pr-testing`   |
| `0.99` source             | rewritten to the PR branch each run | fixed to `#apify-test-tools/pr-testing`, rewritten only if it's wrong |
| Apify token               | write                               | BUILD-only is enough                                                  |
| GitHub token              | whatever the caller gives, unused   | `contents: write`, used by one step only                              |

### Why the permissions live in the caller

The reusable workflow can't declare `permissions: contents: write` on the job that publishes, `platformBuildFromBranch`. A job-level `permissions` block is static, not conditional on an input, and GitHub fails the whole run at startup when a nested job asks for more than the caller granted. That would break every caller that doesn't opt in. So `platformBuildFromBranch` declares nothing and uses what the caller grants. It installs no dependencies and runs only the bundled CLI, so that token never shares a VM with dependency code. `platformBuild` declares `contents: read`, and so does `platformTest`, which installs the dependencies and runs the tests.

When the switch is on and the grant is missing, the publish step fails with: "use-pr-testing-branch needs `contents: write` in the `permissions` of the job that calls the workflow". A missing grant shows up as a 403 on the push.

`unitTest` can declare `permissions: contents: read` today. That only ever narrows the token, so it's safe for everyone.

### What else changes, and why it's safe for v1

- **CLI `build --source-branch <branch>`:** a new flag. Without it, `build` does exactly what it does today. With it, see 5.
- **CLI `setup-test-version`:** a new command. It does nothing unless someone runs it.
- **`build` skips `version.update` when the version already has the URL it would set.** Rewriting a version with the same values changes nothing, so this is safe for everyone, and it's what lets master's CI run with a BUILD-only token: the default version already points at `#master`. There's no switch on the master workflow. A repo swaps the token, and if the URL is wrong, the build fails with a clear error instead of a bare 403.
- **Publish step:** a step of `public_pr-build-test.yaml`, skipped unless the input is on. (The base PR split the setup action into `setup` and `install-dependencies` and turned `persist-credentials` off everywhere, so the step sits between them in the workflow.)
- **No guard for local builds:** a developer's `build --version-number 0.99` with a write token still repoints `0.99` to their branch, as today. A guard would also block opting out. The next PR build then tries to point `0.99` back, and with a BUILD-only token fails with "run `setup-test-version`".

### Opting in

For each repo:

1. Run `setup-test-version` locally with a write token. This repoints `0.99` and sets its build tag and env vars. The first PR run creates `apify-test-tools/pr-testing`.
2. Add the ruleset exception for `apify-test-tools/pr-testing`, if the repo has a ruleset covering all branches.
3. Set `use-pr-testing-branch: true` and the permissions in the PR caller. Merge, and check one PR.
4. Swap the build tokens in `CONFIG_SECRETS` for BUILD-only ones, in both the PR caller and the master caller.

Step 4 comes last on purpose. Until then, a write token still works in either mode, and in the new mode `build` fixes a wrong `0.99` URL by itself.

### Opting out

Set the input back to `false` and give the PR caller a write token again. The next PR run repoints `0.99` to its branch, as today. `apify-test-tools/pr-testing` can then be deleted.

### `workflows-v2`

The input defaults to `true`, or goes away, and the version-rewriting path in the PR workflow is removed. Callers still on `@workflows-v1` keep working, because a major tag freezes where it is.

## The PR job, step by step

With `use-pr-testing-branch: true`:

```
platformBuild            (contents: read; no dependency code)
  setup: checkout (persist-credentials: false), Node.js, bundled CLI
  restore stored builds (read only)
  find affected Actors
  Build                                          <- only when nothing needs building from the branch, or for forks
  outputs: the Actors to build, the commit to build

platformBuildFromBranch  (caller's grant; no dependency code; skipped when nothing needs building)
                         (concurrency group apify-test-tools/pr-testing, queue: max: one run at a time, see 2)
  setup: shallow checkout of that commit
  publish to pr-testing                          <- the only step with GITHUB_TOKEN
  Build --source-branch                          <- Apify BUILD token; the group is free once the job ends
  outputs: the builds

platformTest             (contents: read; runs and fails if a build job failed)
  setup: checkout of that commit
  restore stored builds
  install dependencies (npm ci / pnpm install)   <- the first time any dependency code runs, on another VM
  test                                           <- tests run on build IDs, so they don't hold the group
  store last validated commit
```

## 1. GitHub token: passed explicitly, to one step

Yes, the token reaches only the step we pass it to:

- `actions/checkout` runs with `persist-credentials: false`, so the token isn't written to `.git/config`.
- `GITHUB_TOKEN` isn't in a step's environment unless we put it there. The publish step gets it with `env: GH_TOKEN: ${{ github.token }}`, and no other step does.

**The publish step must not share a job with anything from the PR's dependency tree.** Steps of one job run on the same VM, as a user with passwordless `sudo`, and the runner process holds the job's secrets, `GITHUB_TOKEN` included: code with root can read them from its memory, as the 2025 tj-actions/changed-files attack did. Even without that, once `npm ci` has run, a postinstall script can take over every later step in the job, with no token in sight:

- `$GITHUB_ENV` can set `LD_PRELOAD`, `NODE_OPTIONS` or `GIT_*` variables.
- `$GITHUB_PATH` can put a fake `git` or `gh` first.
- `.git/hooks/pre-push` runs on `git push`.

That's why publishing and building run in `platformBuildFromBranch`, a job that installs no dependencies. The dependencies and the tests run in `platformTest`, on another VM with a read-only token. The publish step gets the token in its `env`. The caller grants the permissions, see [Opt-in](#opt-in).

Fork PRs get no secrets and a read-only token. They never reach `platformBuildFromBranch`: `platformBuild` builds them the default way, which fails on the missing Apify token, as it does today.

## 2. One run at a time: a concurrency queue

Two PRs can't use `apify-test-tools/pr-testing` at once. If PR B pushes before PR A's build has cloned the repo, A's build contains B's code. The race exists today too, between `version.update` and `build`.

**`platformBuildFromBranch` is in one [concurrency group](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency) for the repository, with `queue: max`.** GitHub runs one job of the group at a time. The others wait as pending, up to 100, and start roughly in the order they started waiting. With the default `queue: single`, only one job can wait and a newer one cancels it, so a burst of PRs (Renovate) would mostly get cancelled; `queue: max` is what makes the group usable here.

- **To acquire, do nothing:** GitHub starts the job when the group is free. A pending job shows as waiting in the PR's checks.
- **To release, do nothing:** the group is free when the job ends, however it ends: succeeded, failed, cancelled, or its runner died.
- **The group is held for the whole job,** so the job does only what needs the branch: a shallow checkout, the push, and the build. Finding the affected Actors happens before, in `platformBuild`, and the tests after, in `platformTest`. A run with nothing to build skips the job and never waits.
- **The handoff costs a runner:** a pending job has no VM, so it gets one only when the group frees up, then checks out the commit. That's the main cost, estimated at 10–20 s per handoff, to be measured in the spike.

Moving the branch is still a compare-and-swap: a fast-forward-only update, `PATCH /repos/{owner}/{repo}/git/refs/heads/apify-test-tools/pr-testing` with `force: false`, onto a commit whose parent is the tip it fetched (or `POST .../git/refs`, which fails if the branch exists). Inside the queue nothing else moves it, so a rejected update means something outside it did: the run fails and says so, rather than overwriting code another build may be cloning.

Each commit still names its PR and run, so `git log apify-test-tools/pr-testing` shows what every build of `0.99` contained:

```
apify-test-tools/pr-testing: org/repo#123 @ 3f2a9c1

PR-Head: 3f2a9c1...
Run: 1234567890/1
```

### The alternative: a lock in the branch

Before `queue: max`, a concurrency group could hold only one waiting job, so the tip of the branch was the lock: its `Run:` trailer named the holder, and a waiting run polled the holder's jobs (`actions: read`) every second, for up to 60 min, until the holder's Build step had completed, then pushed with the compare-and-swap above. Each poll was a conditional request, so the 304s cost no rate limit.

Compared with the queue:

- **Faster handoff:** about a second, since the waiting run already has its VM, plus however late GitHub reports the step as completed. The queue needs a new runner and a checkout per handoff, estimated at 10–20 s.
- **More to own:** about 300 more lines of script and tests, `actions: read` on every caller, and a 60 min wait limit of our own. The queue is a native feature, shows waiting runs in the PR's checks, and needs neither.

Runs that don't collide never wait with either, but with the queue every run that builds also starts the separate job, an estimated 10–20 s more. Which wins depends on how often runs collide: the spike measures the handoff.

## 3. Workflow files: strip `.github` from `apify-test-tools/pr-testing`

GitHub refuses a push from `GITHUB_TOKEN` that changes `.github/workflows/*`, because that token can't get the `workflows` permission.

Two passes wouldn't fix this. The check looks at what the push changes on `apify-test-tools/pr-testing`, and `apify-test-tools/pr-testing` jumps between unrelated PRs all the time:

- PR A was based on master from before a workflow change.
- PR B is based on master from after it.
- Publishing B then "changes workflows", even though B never touched them.

Any pair of PRs whose `.github/workflows` differ would hit this, so it would come and go at random.

The fix: the commit published to `apify-test-tools/pr-testing` is the PR head's tree with `.github/` removed, and its parent is the previous `apify-test-tools/pr-testing` tip. The workflow files on `apify-test-tools/pr-testing` then never change, so the refusal can't happen. Actor builds don't read `.github/`.

The commit is made through GitHub's Git database API, not pushed, because organizations can require signed commits on every branch: apify-store has a ruleset that does, with no bypass, and a commit made with `git` in CI has no signature. GitHub signs a commit made through the API with `GITHUB_TOKEN` when the request names no author, committer or signature, so the commit is the github-actions bot's and verified. The tree is computed locally, and only its top-level entries are sent: every subtree and file they point to is already on GitHub, as part of the checked-out commit.

```bash
export GIT_INDEX_FILE="$RUNNER_TEMP/pr-testing.index"
git read-tree HEAD
git rm -r -q --cached --ignore-unmatch .github
tree=$(git write-tree)
# POST /repos/{owner}/{repo}/git/trees   {"tree": <the entries of `git ls-tree $tree`>}   -> must return $tree
# POST /repos/{owner}/{repo}/git/commits {"message": ..., "tree": $tree, "parents": [$prev_tip]}   # message as in 2
# then the fast-forward-only ref update of section 2, and `git fetch origin <commit>` for `build --source-branch`
```

Changes made with `GITHUB_TOKEN` don't trigger `on: push` workflows, so `apify-test-tools/pr-testing` doesn't run anything by itself.

## 4. One-off setup: `apify-test-tools setup-test-version`

A human runs this locally with a token that has write. It's idempotent, has `--dry-run`, and covers every Actor in the config:

- Creates or updates `0.99` with:
    - `sourceType: GIT_REPO`;
    - `gitRepoUrl: <origin>#apify-test-tools/pr-testing[:folder]`, where the repo is checked against the default version's, like `assertRepoUrlMatchesDefaultVersion` does today;
    - an **explicit build tag** `pr-testing`. The command refuses the Actor's default build tag: if `0.99` ever carried `latest`, PR code would go to users.
- Copies env vars from the default version. The API redacts secret values, so the command creates secret variables with placeholder values and lists them for the human to fill in through the Console. The `require-env-vars-in-sync` check keeps catching drift afterwards.
  It doesn't touch the default version: master's `build` already skips the update when the default version points at `#master`, which it does after any earlier release. It doesn't create `apify-test-tools/pr-testing` either; the first PR run does.

Most Actors already have a `0.99` pointing at whichever PR branch was tested last, so for them this is a repoint.

Re-run it when:

- an Actor is added, or
- an Actor moves folders.

CI catches both cases (see 5).

## 5. CLI: `build --source-branch`

The flag means: "build this version from `<origin>#<branch>[:folder]`, not from the checked-out branch".

`build` compares the version's `gitRepoUrl` with the URL it expects:

- **The same:** no `version.update`, just the build. This is the normal case, and a BUILD-only token is enough. Without the flag, the same skip applies to the default version on master (see [Opt-in](#opt-in)).
- **Different:** it updates the version, as today. That needs a write token. With a BUILD-only token, the 403 becomes "`0.99` of <Actor> points at <url>, run `setup-test-version`".

With the flag, `build` also fails if:

- the version doesn't exist, because only `setup-test-version` creates it, with the right build tag and env vars;
- its build tag is the Actor's default build tag.

Other `build` behaviour:

- The env var sync check stays as it is.
- With the flag, `build` checks that `origin/<branch>` holds the checked-out code: its tree equals `HEAD`'s, or `HEAD`'s without `.github/`. This is a cheap guard against lock bugs and manual pushes, and needs no trailer parsing.
- With the flag, `build` doesn't need `getCurrentBranch`, so a detached HEAD works.

Nothing else changes:

- stored builds in `pr-builds.json`;
- reusing default builds;
- `get-affected-actors`.

Builds are immutable, so reusing them stays safe.

`build-from-local` still updates `0.98`, which needs write. It's a local command run with a developer's own token, so that's fine.

## 6. Tokens

Once a repo has opted in, every Apify token its CI uses can be a BUILD-only scoped token. `CONFIG_SECRETS` maps token names to values in the caller, so `apify-test-tools.config.json` doesn't change; each repo only swaps the secret values.

## 7. Smaller items

- **Rulesets:** `apify-test-tools/pr-testing` needs an exception wherever a ruleset covers all branches, for example to block force pushes or require PRs. `GITHUB_TOKEN` can't bypass a ruleset otherwise.
- **Stale-branch cleanup** must skip `apify-test-tools/pr-testing`.
- **GitHub UI:** collaborators may see a "apify-test-tools/pr-testing had recent pushes — Compare & pull request" banner. It's cosmetic.
- **Dependabot PRs** run with a read-only token by default. The `permissions:` key in the caller can raise it, but check that in the spike.
- **Private repos:** Apify reads `apify-test-tools/pr-testing` with the same deploy key it uses today.

## Rollout

1. **Spike** in [testing-repo-for-github-actions](https://github.com/apify-store/testing-repo-for-github-actions), the e2e fixture repo:
    - a BUILD-only token can build and run `delete-old-builds`;
    - the queue works with three PRs started together (none cancelled) and with a cancelled run, and how long each handoff takes;
    - the stripped commit builds the same as the PR branch;
    - a caller that doesn't grant `contents: write` and doesn't set the input still runs as today.
2. **CLI**, all additive:
    - `setup-test-version`;
    - `build --source-branch`;
    - skip `version.update` when the URL already matches;
    - the guard for local builds.

    Unit tests cover the URL, build tag and trailer checks, and an e2e case covers the new mode.

3. **Workflows:** add the `use-pr-testing-branch` input, defaulting to `false`, and the composite action inputs. Document it in `docs/workflows.md` as an opt-in section with the steps from [Opting in](#opting-in).
4. **Opt in** a couple of repos by hand, then announce it.
5. **`workflows-v2`:** make it the default and remove the version-rewriting path.

## Open questions

- GitHub documents no limit on how long a job may wait in a concurrency group. Do we need our own, e.g. failing a run that waited over an hour?
- What should the `--source-branch` flag be called?
- Should the opt-in be announced per team, or should we migrate the repos ourselves, since every repo needs a person with a write token for `setup-test-version` anyway?
