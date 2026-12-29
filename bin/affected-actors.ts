import type { CommandLogger } from './command-logger.js';
import { type ChangedActors, getChangedActors } from './diff-changes.js';
import {
    findCommitSha,
    getChangedFilesBetween,
    getChangelogAdditions,
    getCommitsBetween,
    getMergeBase,
    resolveCommitSha,
    resolveReleaseBaseCommit,
} from './git.js';
import { debug } from './logger.js';
import { readStoredBuilds, type StoredBuild } from './stored-builds.js';
import type { ActorConfig, Commit, ExistingBuild, GitRange } from './types.js';
import { readConfigFile, readRepoSettings } from './utils/config/load-config.js';

// The range always ends at the checked-out commit: check out what you want to inspect
const HEAD = 'HEAD';

interface AffectedActorsOptions {
    /**
     * Base usually points to the master branch
     * Only what HEAD changes compared to base counts, like `git diff base...HEAD` or GitHub's "Files changed" tab:
     * the branch's own changes, not what it merged in from base.
     */
    base?: string;
    /**
     * With `base` it's the last validated commit of the branch: Actors that didn't change after it are left out.
     * It's ignored when it is HEAD (a rerun) or isn't in the local history. Without `base` everything after it
     * counts, and it must be an ancestor of HEAD (e.g. the last release).
     */
    since?: string;
    /**
     * JSON file with the builds earlier runs of a PR made and tested, as `build` prints them. An Actor whose only
     * changes are tests gets its stored build in `testChangedActors`, so `build` doesn't build it again. A missing file
     * has none.
     */
    storedBuilds?: string;
    actors: string[];
    ignore: string[];
}

/** The JSON document `get-affected-actors` prints. Versioned, since other commands and workflows consume it. */
interface AffectedActors {
    version: 1;
    head: string;
    /** The commits, changed files and changelog describe the whole range, `--since` with `--base` only narrows the Actors. */
    commits: Commit[];
    changedFiles: string[];
    changelog: string | null;
    /**
     * Actors with at least one functional change. They need a new build and tests. Only the names: the config file
     * stays the source of truth for the rest.
     */
    functionallyChangedActors: { actorFullName: string }[];
    /** Actors whose changes are all cosmetic (linked docs, cosmetic actor/schema JSON). They only need a release build. */
    cosmeticallyChangedActors: { actorFullName: string }[];
    /**
     * Actors without a functional change whose platform tests (`platformTestsGlob` in the config) changed in their
     * context. Their tests need to run, but a test change alone needs no release. An Actor can also be in
     * `cosmeticallyChangedActors`, but never in `functionallyChangedActors`, which needs a new build anyway.
     */
    testChangedActors: TestChangedActor[];
}

interface TestChangedActor {
    actorFullName: string;
    /**
     * The existing build that can run the tests, so `build` doesn't build the Actor again:
     * - `default`: the branch didn't change the Actor's code compared to base (`base...HEAD`, whatever `--since` is),
     *   so its default build has the same code.
     * - a stored build (`--stored-builds`): the branch changed the code, and an earlier run of the PR built it.
     * Without it, the branch changed the code and no build of it is stored, so `build` builds the Actor.
     */
    build?: ExistingBuild;
}

/** Which existing build, if any, can run the tests of an Actor whose only changes since `--since` are tests. */
const existingBuildFor = (
    actor: ActorConfig,
    changedVsBase: ChangedActors,
    storedBuilds: StoredBuild[],
): ExistingBuild | undefined => {
    if (!changedVsBase.functional.includes(actor)) return 'default';
    const stored = storedBuilds.find(({ actorFullName }) => actorFullName === actor.actorFullName);
    if (!stored) return undefined;
    const { buildId, actorRawId, buildNumber } = stored;
    return { buildId, actorRawId, buildNumber };
};

const actorNames = (configs: ActorConfig[]) => configs.map(({ actorFullName }) => ({ actorFullName }));

/**
 * This is Juan's magical algorithm where we need just 2 git diffs to determine functional changes on Actors.
 *
 * Naively, we could just check branch HEAD changes vs base or parent of first commit and be done but
 * we do this jiu-jitsu code to apply 2 optimizations:
 * 1. On our PR branch, we track last validated commit (since) that was tested and so we only need to test new commits.
 * 2. We also merge changes from the base branch (usually master) and we can consider those already validated as well.
 *
 * But there is annoying problem: even if both our branch and base are validated, they could have novel interactions and
 * we need to retest those.
 *
 * So we look at:
 * 1. The changes introduced by our branch since the last validated commit (`since..HEAD`).
 * 2. The changes introduced by the branch compared to the base branch (`base...HEAD`). The important part is that this
 * diff does check the whole branch, discarding the last validated commit (since) so it checks those novel interactions problem.
 *
 * The magic is that both need to contain changes for an Actor to be retested:
 * 1. If we have changes only in since..HEAD (and not in base...HEAD), it means those changes came from merging the base alone
 * which is already validated and there were actually no real changes introduced by our branch alone.
 * 2. If we have changes only in base...HEAD (and not in since..HEAD), it means there are no new changes on our branch
 * since it was last validated. base...HEAD has changes that we already validated.
 *
 * This enables to simply do those 2 diffs for each Actor's context separately and only Actors that have changes
 * in both diffs need to be retested.
 *
 * THIS ASSUMES BRANCH IS UP TO DATE WITH BASE WHEN IT MERGES, which we currently require. Only then is HEAD what lands on
 * base, and base's commits validated. Otherwise what lands is HEAD combined with base's newer commits, which nobody
 * tested, however the Actors are picked.
 *
 * In each example the branch's functional change to Actor A was validated at `since`, then one more push follows:
 *
 * Example scenarios:
 * - Our own branch only: a commit changes A's README and B's code.
 *   `since..HEAD`: A cosmetic, B functional. `base...HEAD`: A and B functional.
 *   → A cosmetic, B functional: only B is tested, A's code is still the validated one.
 * - Cosmetic merge: the branch merges base, which only changed linked READMEs and a shared linked changelog.
 *   `since..HEAD`: every Actor using that changelog cosmetic. `base...HEAD`: A functional, since the merged
 *   files now match base and drop out of it.
 *   → A cosmetic, the other Actors left out: nothing is tested.
 * - Functional merge: the branch merges base, which changed code of A and of C.
 *   `since..HEAD`: A and C functional. `base...HEAD`: A functional.
 *   → A functional, C left out: A is tested, since base's change can interact with the branch's, while C only has
 *   base's change, which base already validated.
 */
const intersectChangedInBranchVsSince = (branch: ChangedActors, sinceValidated: ChangedActors): ChangedActors => {
    const narrowed: ChangedActors = {
        functional: [],
        cosmetic: [],
        // The same rule for tests: the branch changed them, and they changed again since they were last validated
        test: branch.test.filter((actor) => sinceValidated.test.includes(actor)),
    };
    // All checks are done for each Actor separately, that's cleanest and most accurate
    for (const actor of [...branch.functional, ...branch.cosmetic]) {
        // base...HEAD
        const changedFunctionallyOnBranch = branch.functional.includes(actor);
        // since..HEAD
        const changedFunctionallySince = sinceValidated.functional.includes(actor);

        // changedSince is used for release. Release cares also about cosmetic.
        const changedSince = changedFunctionallySince || sinceValidated.cosmetic.includes(actor);

        // Nothing changed since the last validation, so the branch's change to this Actor is already validated
        if (!changedSince) continue;

        // As we said, only intersection counts as functional, otherwise it's cosmetic
        if (changedFunctionallyOnBranch && changedFunctionallySince) {
            narrowed.functional.push(actor);
        } else {
            narrowed.cosmetic.push(actor);
        }
    }
    return narrowed;
};

const logGroup = <T extends { actorFullName: string }>(
    logger: CommandLogger,
    label: string,
    actors: T[],
    describe: (actor: T) => string = (actor) => actor.actorFullName,
) => {
    if (!actors.length) return;
    const limit = 10;
    const rest = actors.length - limit;
    logger.info(`  ${label}: ${actors.slice(0, limit).map(describe).join(', ')}${rest > 0 ? ` (+${rest} more)` : ''}`);
    if (rest > 0) debug(() => `  ${label} (remaining): ${actors.slice(limit).map(describe).join(', ')}`);
};

const touched = ({ functional, cosmetic, test }: ChangedActors) => new Set([...functional, ...cosmetic, ...test]);

/** Report the workflow's next step from the same lists we send to stdout. */
const logSelection = (
    logger: CommandLogger,
    result: AffectedActors,
    branch: ChangedActors,
    recent: ChangedActors | undefined,
    isPr: boolean,
) => {
    const {
        functionallyChangedActors: functional,
        cosmeticallyChangedActors: cosmetic,
        testChangedActors: tests,
    } = result;
    logger.info('Selection');
    if (!isPr) {
        logGroup(logger, 'Release (functional changes)', functional);
        logGroup(logger, 'Release (cosmetic changes)', cosmetic);
        const released = new Set(cosmetic.map((actor) => actor.actorFullName));
        logGroup(
            logger,
            'Skip (only platform tests changed)',
            tests.filter((actor) => !released.has(actor.actorFullName)),
        );
        logger.info(`Actors selected for release: ${functional.length + cosmetic.length}`);
        return;
    }

    logGroup(logger, 'Build and test (functional changes)', functional);
    const rebuild = tests.filter((actor) => !actor.build);
    logGroup(logger, 'Build and test (tests changed, no stored PR build)', rebuild);
    logGroup(
        logger,
        'Test on default build (tests changed, no code changes on PR)',
        tests.filter((actor) => actor.build === 'default'),
    );
    logGroup(
        logger,
        'Test on stored PR build if still usable (tests changed)',
        tests.filter((actor) => typeof actor.build === 'object'),
        ({ actorFullName, build }) =>
            typeof build === 'object' ? `${actorFullName} (${build.buildNumber})` : actorFullName,
    );
    const testing = new Set(tests.map((actor) => actor.actorFullName));
    logGroup(
        logger,
        'Skip (cosmetic changes only)',
        cosmetic.filter((actor) => !testing.has(actor.actorFullName)),
    );
    if (recent) {
        const onBranch = touched(branch);
        const sinceValidation = touched(recent);
        const selected = new Set([...functional, ...cosmetic, ...tests].map((actor) => actor.actorFullName));
        const skipped = [...onBranch].filter((actor) => !selected.has(actor.actorFullName));
        logGroup(
            logger,
            'Skip (already validated)',
            skipped.filter((actor) => !sinceValidation.has(actor)),
        );
        logGroup(
            logger,
            'Skip (no matching change type in both comparisons)',
            skipped.filter((actor) => sinceValidation.has(actor)),
        );
        logGroup(
            logger,
            'Skip (no changes on this PR)',
            [...sinceValidation].filter((actor) => !onBranch.has(actor)),
        );
    }
    const total = functional.length + tests.length;
    logger.info(
        total
            ? `Actors to test: ${total}. New builds required: ${functional.length + rebuild.length}. Existing builds to try: ${tests.length - rebuild.length}.`
            : 'No Actors selected for building or testing.',
    );
};

/**
 * Finds the Actors whose context changed in the given range. `base` selects the branch's own changes
 * (a PR), `since` the changes after a known commit (a release, or the last validated commit of a PR).
 */
export const getAffectedActors = async (
    { base, since: sinceOption, storedBuilds: storedBuildsFile, actors, ignore }: AffectedActorsOptions,
    logger: CommandLogger,
): Promise<AffectedActors> => {
    // An empty --since (e.g. an empty cache file) means the same as not passing it
    const since = sinceOption || undefined;
    if (!base && !since) {
        throw new Error('Pass --base, --since, or both to select the commits to inspect.');
    }

    const actorConfigs = await readConfigFile({ actors, ignore });
    const { platformTestsGlob } = await readRepoSettings();
    const { builds: storedBuilds, invalid } = await readStoredBuilds(storedBuildsFile);
    if (invalid) {
        logger.warn(`Stored builds file ${storedBuildsFile} is invalid. PR builds cannot be reused: ${invalid}`);
    }
    const warned = new Set<string>();
    const getChangedInRange = async (label: string, range: GitRange) => {
        logger.info(`${label} (${range.fromRef.slice(0, 8)} → ${range.toRef.slice(0, 8)})`);
        const changedFiles = await getChangedFilesBetween(range.fromRef, range.toRef);
        logger.info(`  Changed files: ${changedFiles.length}`);
        const changedActors = await getChangedActors({
            filepathsChanged: changedFiles,
            actorConfigs,
            range,
            platformTestsGlob,
        });
        for (const file of changedActors.unmatchedTests) {
            if (warned.has(file)) continue;
            warned.add(file);
            logger.warn(
                `Test file ${file} is outside every selected Actor's context, so changing only it builds and tests nothing. ` +
                    'Add its folder to "overrideActorContext" of the Actors it tests.',
            );
        }
        logGroup(logger, 'Functional', changedActors.functional);
        logGroup(logger, 'Cosmetic', changedActors.cosmetic);
        logGroup(logger, 'Platform tests', changedActors.test);
        if (!touched(changedActors).size) logger.info('  No changes affect the selected Actors.');
        return { changedFiles, changedActors };
    };

    const headSha = await resolveCommitSha(HEAD);
    const rangeVsBase: GitRange = {
        // merge base = PR, release base = push to master (release)
        fromRef: base ? await getMergeBase(base, HEAD) : await resolveReleaseBaseCommit(since!),
        toRef: headSha,
    };

    logger.info(`Finding affected Actors at HEAD ${headSha.slice(0, 8)}. Actors considered: ${actorConfigs.length}.`);
    let validatedSha: string | undefined;
    if (base && since) {
        const commit = await findCommitSha(since);
        if (!commit) {
            logger.warn(`Last validated commit ${since} is missing from local history. Checking the whole PR.`);
        } else if (commit === headSha) {
            logger.info('Last validated commit is HEAD. Rechecking the whole PR.');
        } else if (commit === rangeVsBase.fromRef) {
            logger.info('Last validation matches the merge base. Checking the whole PR once.');
        } else {
            validatedSha = commit;
        }
    } else if (base) {
        logger.info('No previous validation supplied. Checking the whole PR.');
    }

    const { changedFiles, changedActors: changedVsBase } = await getChangedInRange(
        base ? `PR changes relative to ${base}` : 'Changes since the last release',
        rangeVsBase,
    );
    const recent = validatedSha
        ? (await getChangedInRange('Changes since the last validation', { fromRef: validatedSha, toRef: headSha }))
              .changedActors
        : undefined;
    const changedActors = recent ? intersectChangedInBranchVsSince(changedVsBase, recent) : changedVsBase;

    const result: AffectedActors = {
        version: 1,
        head: headSha,
        commits: await getCommitsBetween(rangeVsBase.fromRef, rangeVsBase.toRef),
        changedFiles,
        changelog: await getChangelogAdditions(
            rangeVsBase.fromRef,
            rangeVsBase.toRef,
            changedFiles,
            actorConfigs.flatMap(({ actorJson }) => (actorJson.changelog ? [actorJson.changelog] : [])),
        ),
        functionallyChangedActors: actorNames(changedActors.functional),
        cosmeticallyChangedActors: actorNames(changedActors.cosmetic),
        testChangedActors: changedActors.test
            .filter((actor) => !changedActors.functional.includes(actor))
            .map((actor) => {
                const build = existingBuildFor(actor, changedVsBase, storedBuilds);
                return build ? { actorFullName: actor.actorFullName, build } : { actorFullName: actor.actorFullName };
            }),
    };
    const affected = new Set([...touched(changedVsBase), ...(recent ? touched(recent) : [])]);
    const unaffected = actorConfigs.length - affected.size;
    if (unaffected) logger.info(`Unaffected Actors: ${unaffected}`);
    logSelection(logger, result, changedVsBase, recent, Boolean(base));
    return result;
};
