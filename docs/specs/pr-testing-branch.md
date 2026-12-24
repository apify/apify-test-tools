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

| `use-pr-testing-branch` | `false` (default)                   | `true`                                                                |
| ----------------------- | ----------------------------------- | --------------------------------------------------------------------- |
| checkout                | as today                            | `persist-credentials: false`                                          |
| publish step            | not run                             | runs after checkout, before install, one run at a time                |
| `build` call            | `--version-number 0.99`, as today   | `--version-number 0.99 --source-branch apify-test-tools/pr-testing`   |
| `0.99` source           | rewritten to the PR branch each run | fixed to `#apify-test-tools/pr-testing`, rewritten only if it's wrong |
| Apify token             | write                               | BUILD-only is enough                                                  |
| GitHub token            | whatever the caller gives, unused   | `contents: write`, used by one step only                              |

### Why the permissions live in the caller

The reusable workflow can't declare `permissions: contents: write` on the job that publishes, `platformBuild`. A job-level `permissions` block is static, not conditional on an input, and GitHub fails the whole run at startup when a nested job asks for more than the caller granted. That would break every caller that doesn't opt in. So `platformBuild` declares nothing and uses what the caller grants. It installs no dependencies and runs only the bundled CLI, so that token never shares a VM with dependency code. `platformTest`, which installs the dependencies and runs the tests, declares `contents: read`.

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
platformBuild  (caller's grant; no dependency code; concurrency group apify-test-tools/pr-testing, queue: max, see 2)
  setup: checkout (persist-credentials: false), Node.js, bundled CLI
  restore stored builds (read only)
  find affected Actors
  publish to pr-testing                          <- the only step with GITHUB_TOKEN; skipped when nothing needs building
  Build                                          <- Apify BUILD token; ends once every build has cloned pr-testing and
                                                    started its Docker build (build --wait-until docker-build). The
                                                    job, and with it the group, ends right after
  outputs: the builds, the commit they were built from

platformTest   (contents: read; needs platformBuild, runs and fails if it failed)
  setup: checkout of that commit
  restore stored builds
  install dependencies (npm ci / pnpm install)   <- the first time any dependency code runs, on another VM
  test                                           <- waits for the builds with the test tokens, then tests on build IDs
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

That's why publishing and building run in `platformBuild`, a job that installs no dependencies. The dependencies and the tests run in `platformTest`, on another VM with a read-only token. The publish step gets the token in its `env`. The caller grants the permissions, see [Opt-in](#opt-in).

Fork PRs get no secrets and a read-only token. The publish step is skipped for them, and the build then fails on the missing Apify token, as it does today.

## 2. One run at a time: a concurrency queue on `platformBuild`

Two PRs can't use `apify-test-tools/pr-testing` at once. If PR B pushes before PR A's build has cloned the repo, A's build contains B's code. The race exists today too, between `version.update` and `build`.

**With the input on, `platformBuild` is in one [concurrency group](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency) for the repository, `apify-test-tools/pr-testing`, with `queue: max`.** Without it, each run gets a group of its own, so nothing waits. GitHub runs one job of the group at a time. The others wait as pending, up to 100, and start roughly in the order they started waiting. With the default `queue: single`, only one job can wait and a newer one cancels it, so a burst of PRs (Renovate) would mostly get cancelled.

- **To acquire, do nothing:** GitHub starts the job when the group is free. A pending job shows as waiting in the PR's checks.
- **To release, do nothing:** the group is free when the job ends, however it ends: succeeded, failed, cancelled, or its runner died.
- **No job is added before the builds start.** The queue is on the job that already finds the affected Actors, publishes and builds, so a run that doesn't collide with another waits for no extra runner.
- **The group is held for the whole job:** a waiting job gets its runner only once the group frees up, then sets up, checks out the full history, restores the stored builds and finds the affected Actors before it pushes. That's the cost of each handoff: 13–18 s from one run releasing the group to the next one having published, measured over four handoffs in the testing repo. The group is then held until every Apify build has started its Docker build, see below.
- **Runs with nothing to build wait too** while another run builds: the group is entered before the job knows whether it has anything to build.

**The group doesn't wait for the builds to finish.** A build needs `apify-test-tools/pr-testing` only until it has cloned it. So `build --wait-until docker-build` returns once every build has started its Docker build, which ends the job. That is just past the clone, and lets the platform's `actor.json` and schema checks still fail the Build step. The builds go on while `platformTest` starts and installs the dependencies, and its Test step waits for them.

**Each build is checked against the commit it cloned.** The build's log names it (`Cloned commit ID: <sha>`), and `build` fails if it isn't the commit the run published. So if something outside the queue moved the branch, the run fails instead of testing the wrong code.

Moving the branch is still a compare-and-swap: a fast-forward-only update, `PATCH /repos/{owner}/{repo}/git/refs/heads/apify-test-tools/pr-testing` with `force: false`, onto a commit whose parent is the tip it fetched (or `POST .../git/refs`, which fails if the branch exists). Inside the queue nothing else moves it, so a rejected update means something outside it did: the run fails and says so, rather than overwriting code another build may be cloning.

Each commit still names its PR and run, so `git log apify-test-tools/pr-testing` shows what every build of `0.99` contained:

```
apify-test-tools/pr-testing: org/repo#123 @ 3f2a9c1

PR-Head: 3f2a9c1...
Run: 1234567890/1
```

### Alternatives

Both were built and dropped in favour of the queue:

- **A lock in the branch tip:** a waiting run polled the holder's jobs every second until its Build step had completed. Handoffs would take about a second (not measured), since the waiting run already has its VM, and runs with nothing to build never waited. It cost about 300 more lines of script and tests, `actions: read` on every opted-in caller, and a wait limit of our own.
- **A separate queued job for the push and the build** (apify/apify-test-tools#58): runs with nothing to build never wait, and `platformBuild` can be read-only. But every run that builds waits for that extra job's runner, collision or not, before the Apify builds start.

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
- With the flag, `build` checks that `origin/<branch>` holds the checked-out code: its tree equals `HEAD`'s, or `HEAD`'s without `.github/`. This is a cheap guard against queue bugs and manual pushes, and needs no trailer parsing.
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

- **Rulesets:** `apify-test-tools/pr-testing` needs an exception wherever a ruleset that covers all branches requires PRs or status checks. `GITHUB_TOKEN` can't bypass a ruleset otherwise. Rules that require signed commits or block force pushes need none, see section 3.
- **Stale-branch cleanup** must skip `apify-test-tools/pr-testing`.
- **GitHub UI:** collaborators may see a "apify-test-tools/pr-testing had recent pushes — Compare & pull request" banner. It's cosmetic.
- **Dependabot PRs** run with a read-only token by default. The `permissions:` key in the caller can raise it, but check that in the spike.
- **Private repos:** Apify reads `apify-test-tools/pr-testing` with the same deploy key it uses today.

## Rollout

1. **Spike** in [testing-repo-for-github-actions](https://github.com/apify-store/testing-repo-for-github-actions), the e2e fixture repo:
    - done: three PRs started together all queue, none is cancelled, and each tests its own builds (twice, see section 2 for the times);
    - done: the published commit is signed and passes the organization's rulesets, and Apify builds from a branch with a slash in its name;
    - to do: a BUILD-only token can build and run `delete-old-builds`. So far the token was one that can change the Actors;
    - to do: a run cancelled while it waits, and while it holds the group;
    - to do: a caller that doesn't grant `contents: write` and doesn't set the input still runs as today.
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
