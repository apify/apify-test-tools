import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { MockInstance } from 'vitest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { getAffectedActors } from '../../../bin/affected-actors.js';
import * as DiffChanges from '../../../bin/diff-changes.js';
import * as Git from '../../../bin/git.js';
import * as StoredBuilds from '../../../bin/stored-builds.js';
import type { ActorConfig, Commit } from '../../../bin/types.js';
import * as LoadConfig from '../../../bin/utils/config/load-config.js';
import { ExistingDir, ExistingFile, RelativeDir, RelativeFile } from '../../../bin/utils/path/repo-relative.js';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

const originalCwd = process.cwd();
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'apify-affected-actors-'));
process.chdir(fixtureRoot);
afterAll(() => {
    process.chdir(originalCwd);
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

const changelog = new RelativeFile('docs/releases.md');
const actorConfig = (name: string): ActorConfig => {
    const folder = `actors/${name}`;
    fs.mkdirSync(`${folder}/.actor`, { recursive: true });
    fs.writeFileSync(`${folder}/.actor/actor.json`, '{}');
    const context = new RelativeDir(folder);
    return {
        actorFullName: `owner/${name}`,
        folder: new ExistingDir(folder),
        buildTokenEnvVar: 'APIFY_TOKEN',
        testTokenEnvVar: 'APIFY_TOKEN',
        dockerContextDir: context,
        contextPaths: [context],
        actorJson: { file: new ExistingFile(`${folder}/.actor/actor.json`), dockerContextDir: context, changelog },
    };
};
const actorA = actorConfig('a');
const actorB = actorConfig('b');

const headSha = 'f'.repeat(40);
const sinceSha = '5'.repeat(40);
const commit = (sha: string): Commit => ({ sha, author: 'Dev<dev@example.com>', date: 'Date', message: 'msg' });
const commits = [commit('1'.repeat(40)), commit('2'.repeat(40))];
const changedFiles = ['src/main.ts', changelog.path];

const selection = { actors: [], ignore: [] };

describe('getAffectedActors', () => {
    let changedActorsSpy: MockInstance;

    beforeEach(() => {
        vi.clearAllMocks();

        vi.spyOn(LoadConfig, 'readConfigFile').mockResolvedValue([actorA, actorB]);
        vi.spyOn(LoadConfig, 'readRepoSettings').mockResolvedValue({ platformTestsGlob: 'test/platform/**' });
        changedActorsSpy = vi
            .spyOn(DiffChanges, 'getChangedActors')
            .mockResolvedValue({ unmatchedTests: [], functional: [actorA], cosmetic: [actorB], test: [] });
        vi.spyOn(Git, 'resolveCommitSha').mockResolvedValue(headSha);
        vi.spyOn(Git, 'getChangedFilesBetween').mockResolvedValue(changedFiles);
        vi.spyOn(Git, 'getChangelogAdditions').mockResolvedValue('- Added foo');
    });

    it('requires --base or --since', async () => {
        const options = { ...selection };
        await expect(getAffectedActors(options, logger)).rejects.toThrow('Pass --base, --since, or both');
        // An empty --since (e.g. from an empty cache file) counts as not passed
        await expect(getAffectedActors({ ...options, since: '' }, logger)).rejects.toThrow(
            'Pass --base, --since, or both',
        );
    });

    describe('with --base', () => {
        const mergeBaseSha = 'b'.repeat(40);
        let commitsBetweenSpy: MockInstance;

        beforeEach(() => {
            vi.spyOn(Git, 'getMergeBase').mockResolvedValue(mergeBaseSha);
            commitsBetweenSpy = vi.spyOn(Git, 'getCommitsBetween').mockResolvedValue(commits);
        });

        it("inspects the branch's own changes, from where it forked from or last merged --base", async () => {
            const findCommitSpy = vi.spyOn(Git, 'findCommitSha');

            const result = await getAffectedActors({ base: 'origin/master', ...selection }, logger);

            // we had a bug where the branch's own changes were inspected twice
            // once for the branch and once for the --since comparison
            // both with the same ranges
            expect(Git.getChangedFilesBetween).toHaveBeenCalledTimes(1);
            expect(changedActorsSpy).toHaveBeenCalledTimes(1);
            expect(result).toStrictEqual({
                version: 1,
                head: headSha,
                commits,
                changedFiles,
                changelog: '- Added foo',
                // Only the names, the config file stays the source of truth for the rest
                functionallyChangedActors: [{ actorFullName: 'owner/a' }],
                cosmeticallyChangedActors: [{ actorFullName: 'owner/b' }],
                testChangedActors: [],
            });
            expect(Git.getMergeBase).toHaveBeenCalledWith('origin/master', 'HEAD');
            expect(Git.getChangedFilesBetween).toHaveBeenCalledWith(mergeBaseSha, headSha);
            expect(Git.getChangelogAdditions).toHaveBeenCalledWith(mergeBaseSha, headSha, changedFiles, [
                changelog,
                changelog,
            ]);
            expect(commitsBetweenSpy).toHaveBeenCalledWith(mergeBaseSha, headSha);
            expect(changedActorsSpy).toHaveBeenCalledWith({
                filepathsChanged: changedFiles,
                actorConfigs: [actorA, actorB],
                range: { fromRef: mergeBaseSha, toRef: headSha },
                platformTestsGlob: 'test/platform/**',
            });
            expect(findCommitSpy).not.toHaveBeenCalled();
        });

        describe('and --since', () => {
            const sinceFiles = ['README.md'];

            beforeEach(() => {
                vi.spyOn(Git, 'findCommitSha').mockResolvedValue(sinceSha);
                vi.spyOn(Git, 'getChangedFilesBetween').mockImplementation(async (fromRef) =>
                    fromRef === sinceSha ? sinceFiles : changedFiles,
                );
            });

            const getNarrowed = async (
                branch: DiffChanges.ChangedActors,
                sinceValidated: DiffChanges.ChangedActors,
            ) => {
                changedActorsSpy.mockImplementation(async ({ range }) => ({
                    unmatchedTests: [],
                    ...(range.fromRef === sinceSha ? sinceValidated : branch),
                }));
                const result = await getAffectedActors(
                    { base: 'origin/master', since: sinceSha, ...selection },
                    logger,
                );
                return {
                    functional: result.functionallyChangedActors.map(({ actorFullName }) => actorFullName),
                    cosmetic: result.cosmeticallyChangedActors.map(({ actorFullName }) => actorFullName),
                    test: result.testChangedActors.map(({ actorFullName }) => actorFullName),
                };
            };

            it('explains why neither comparison selects an Actor for testing', async () => {
                await getNarrowed(
                    { functional: [actorA], cosmetic: [], test: [] },
                    { functional: [actorB], cosmetic: [], test: [] },
                );
                expect(Git.getChangedFilesBetween).toHaveBeenCalledTimes(2);
                expect(logger.info).toHaveBeenCalledWith(
                    expect.stringContaining('PR changes relative to origin/master'),
                );
                expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Changes since the last validation'));
                expect(logger.info).toHaveBeenCalledWith('  Skip (already validated): owner/a');
                expect(logger.info).toHaveBeenCalledWith('  Skip (no changes on this PR): owner/b');
                expect(logger.info).toHaveBeenLastCalledWith('No Actors selected for building or testing.');
            });

            it('distinguishes stored and default builds without counting cosmetic changes twice', async () => {
                vi.spyOn(StoredBuilds, 'readStoredBuilds').mockResolvedValueOnce({
                    builds: [{ actorFullName: 'owner/a', buildId: 'b1', actorRawId: 'a', buildNumber: '0.99.4' }],
                });
                await getNarrowed(
                    { functional: [actorA], cosmetic: [actorB], test: [actorA, actorB] },
                    { functional: [], cosmetic: [actorB], test: [actorA, actorB] },
                );
                expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('owner/a (0.99.4)'));
                expect(logger.info).toHaveBeenCalledWith(expect.stringMatching(/default build.*owner\/b/));
                expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('Skip'));
                expect(logger.info).toHaveBeenLastCalledWith(
                    'Actors to test: 2. New builds required: 0. Existing builds to try: 2.',
                );
            });

            it('warns once when both comparisons include the same unmatched test', async () => {
                changedActorsSpy.mockResolvedValue({
                    functional: [],
                    cosmetic: [],
                    test: [],
                    unmatchedTests: ['test/platform/a.ts'],
                });
                await getAffectedActors({ base: 'origin/master', since: sinceSha, ...selection }, logger);
                expect(logger.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('test/platform/a.ts'));
            });

            it('classifies the changes since --since separately', async () => {
                await getNarrowed(
                    { functional: [actorA], cosmetic: [], test: [] },
                    { functional: [actorA], cosmetic: [], test: [] },
                );
                expect(changedActorsSpy).toHaveBeenCalledWith({
                    filepathsChanged: sinceFiles,
                    actorConfigs: [actorA, actorB],
                    range: { fromRef: sinceSha, toRef: headSha },
                    platformTestsGlob: 'test/platform/**',
                });
            });

            it('still describes the whole branch', async () => {
                const result = await getAffectedActors(
                    { base: 'origin/master', since: sinceSha, ...selection },
                    logger,
                );
                expect(result.commits).toStrictEqual(commits);
                expect(result.changedFiles).toStrictEqual(changedFiles);
                expect(Git.getChangelogAdditions).toHaveBeenCalledWith(mergeBaseSha, headSha, changedFiles, [
                    changelog,
                    changelog,
                ]);
            });

            it('retests an Actor whose validated change meets a new functional change', async () => {
                await expect(
                    getNarrowed(
                        { functional: [actorA], cosmetic: [], test: [] },
                        { functional: [actorA], cosmetic: [], test: [] },
                    ),
                ).resolves.toStrictEqual({ functional: ['owner/a'], cosmetic: [], test: [] });
            });

            it('leaves out Actors that only the branch changed before --since or only --base changed', async () => {
                await expect(
                    getNarrowed(
                        { functional: [actorA], cosmetic: [], test: [] },
                        { functional: [actorB], cosmetic: [], test: [] },
                    ),
                ).resolves.toStrictEqual({ functional: [], cosmetic: [], test: [] });
            });

            it('takes the less impactful change when the two disagree', async () => {
                // A validated functional change, then only cosmetic changes (e.g. a README merged in from base)
                await expect(
                    getNarrowed(
                        { functional: [actorA], cosmetic: [], test: [] },
                        { functional: [], cosmetic: [actorA], test: [] },
                    ),
                ).resolves.toStrictEqual({ functional: [], cosmetic: ['owner/a'], test: [] });
                // A functional change merged in from base, while the branch only changes the README
                await expect(
                    getNarrowed(
                        { functional: [], cosmetic: [actorA], test: [] },
                        { functional: [actorA], cosmetic: [], test: [] },
                    ),
                ).resolves.toStrictEqual({ functional: [], cosmetic: ['owner/a'], test: [] });
            });

            it('runs the tests of an Actor whose tests the branch changed and changed again since --since', async () => {
                await expect(
                    getNarrowed(
                        { functional: [actorA], cosmetic: [], test: [actorA, actorB] },
                        { functional: [], cosmetic: [], test: [actorA] },
                    ),
                ).resolves.toStrictEqual({ functional: [], cosmetic: [], test: ['owner/a'] });
            });

            it('leaves an Actor with a functional change out of the test-changed Actors', async () => {
                await expect(
                    getNarrowed(
                        { functional: [actorA], cosmetic: [], test: [actorA] },
                        { functional: [actorA], cosmetic: [], test: [actorA] },
                    ),
                ).resolves.toStrictEqual({ functional: ['owner/a'], cosmetic: [], test: [] });
            });

            it('leaves out test changes that only --base or only the validated part of the branch has', async () => {
                await expect(
                    getNarrowed(
                        { functional: [], cosmetic: [], test: [actorA] },
                        { functional: [], cosmetic: [], test: [actorB] },
                    ),
                ).resolves.toStrictEqual({ functional: [], cosmetic: [], test: [] });
            });

            it.each([
                ['matches the merge base', mergeBaseSha],
                ['is HEAD (a rerun)', headSha],
                ['is not in the local history', undefined],
            ])('checks the whole branch when --since %s', async (_, found) => {
                vi.spyOn(Git, 'findCommitSha').mockResolvedValue(found);
                const result = await getAffectedActors(
                    { base: 'origin/master', since: sinceSha, ...selection },
                    logger,
                );
                expect(result.functionallyChangedActors).toStrictEqual([{ actorFullName: 'owner/a' }]);
                expect(changedActorsSpy).toHaveBeenCalledTimes(1);
                expect(Git.getChangedFilesBetween).toHaveBeenCalledTimes(1);
            });
        });
    });

    describe('with --since only', () => {
        let resolveBaseSpy: MockInstance;
        let commitsBetweenSpy: MockInstance;

        beforeEach(() => {
            resolveBaseSpy = vi.spyOn(Git, 'resolveReleaseBaseCommit').mockResolvedValue(sinceSha);
            commitsBetweenSpy = vi.spyOn(Git, 'getCommitsBetween').mockResolvedValue(commits);
        });

        it('inspects everything after --since up to HEAD', async () => {
            const result = await getAffectedActors({ since: 'HEAD~2', ...selection }, logger);

            expect(Git.getChangedFilesBetween).toHaveBeenCalledTimes(1);
            expect(changedActorsSpy).toHaveBeenCalledTimes(1);
            expect(result).toStrictEqual({
                version: 1,
                head: headSha,
                commits,
                changedFiles,
                changelog: '- Added foo',
                // Only the names, the config file stays the source of truth for the rest
                functionallyChangedActors: [{ actorFullName: 'owner/a' }],
                cosmeticallyChangedActors: [{ actorFullName: 'owner/b' }],
                testChangedActors: [],
            });
            expect(logger.info).toHaveBeenCalledWith('  Release (cosmetic changes): owner/b');
            expect(logger.info).toHaveBeenLastCalledWith('Actors selected for release: 2');
            expect(resolveBaseSpy).toHaveBeenCalledWith('HEAD~2');
            expect(commitsBetweenSpy).toHaveBeenCalledWith(sinceSha, headSha);
            expect(Git.getChangedFilesBetween).toHaveBeenCalledWith(sinceSha, headSha);
            expect(Git.getChangelogAdditions).toHaveBeenCalledWith(sinceSha, headSha, changedFiles, [
                changelog,
                changelog,
            ]);
        });

        it("passes only the selected actors' resolved changelogs to extraction", async () => {
            vi.mocked(LoadConfig.readConfigFile).mockResolvedValue([actorB]);
            await getAffectedActors({ since: 'HEAD~2', actors: ['owner/b'], ignore: [] }, logger);
            expect(LoadConfig.readConfigFile).toHaveBeenCalledWith({ actors: ['owner/b'], ignore: [] });
            expect(Git.getChangelogAdditions).toHaveBeenCalledWith(sinceSha, headSha, changedFiles, [changelog]);
        });

        it('does not invent a root changelog when the selected actors have none', async () => {
            vi.mocked(LoadConfig.readConfigFile).mockResolvedValue([
                { ...actorA, actorJson: { ...actorA.actorJson, changelog: undefined } },
            ]);
            await getAffectedActors({ since: 'HEAD~2', ...selection }, logger);
            expect(Git.getChangelogAdditions).toHaveBeenCalledWith(sinceSha, headSha, changedFiles, []);
        });
    });
});
