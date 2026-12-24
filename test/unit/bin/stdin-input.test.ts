import { describe, expect, it } from 'vitest';

import { parseBuildInput, parseNotifyInput, parseTestTargets } from '../../../bin/stdin-input.js';

describe('parseBuildInput', () => {
    it('reads the Actors', () => {
        expect(parseBuildInput('{"actors":[{"actorFullName":"owner/a"}]}')).toStrictEqual({
            actors: [{ actorFullName: 'owner/a' }],
        });
    });

    it('ignores the other fields, so whole get-affected-actors fields can be passed along', () => {
        const input = { head: 'f'.repeat(40), ref: 'feature', actors: [{ actorFullName: 'owner/a', extra: 1 }] };
        expect(parseBuildInput(JSON.stringify(input))).toStrictEqual({ actors: [{ actorFullName: 'owner/a' }] });
    });

    it('accepts an empty list, which builds nothing', () => {
        expect(parseBuildInput('{"actors":[]}')).toStrictEqual({ actors: [] });
    });

    it('rejects empty input, which is what a failed command earlier in a pipe leaves behind', () => {
        expect(() => parseBuildInput('  \n')).toThrow('Expected the Actors to build as JSON on stdin, got nothing');
    });

    it('rejects input that is not JSON', () => {
        expect(() => parseBuildInput('owner/a')).toThrow('not valid JSON');
    });

    it('rejects JSON that is not a list of Actors, e.g. a whole get-affected-actors document', () => {
        expect(() => parseBuildInput('{"functionallyChangedActors":[{"actorFullName":"owner/a"}]}')).toThrow(
            'is not the Actors to build',
        );
    });
});

describe('parseTestTargets', () => {
    const build = { buildId: 'b', actorRawId: 'r', buildNumber: '0.99.1', actorFullName: 'owner/a' };

    it('reads the output of build, keeping only what the lib reads', () => {
        const { actorRawId: _actorRawId, ...target } = build;
        expect(parseTestTargets(JSON.stringify([build]))).toStrictEqual([target]);
        expect(parseTestTargets('[]')).toStrictEqual([]);
    });

    it('reads an Actor without a build, for its default build, ignoring the rest of get-actor-configs', () => {
        const actorConfig = { actorFullName: 'owner/a', folder: 'actors/a', buildTokenEnvVar: 'APIFY_TOKEN_OWNER' };
        expect(parseTestTargets(JSON.stringify([actorConfig]))).toStrictEqual([{ actorFullName: 'owner/a' }]);
    });

    it('ignores testTokenEnvVar from stdin so only the repository config selects the token', () => {
        const input = [{ actorFullName: 'owner/a', testTokenEnvVar: 'OTHER_TOKEN' }];
        expect(parseTestTargets(JSON.stringify(input))).toStrictEqual([{ actorFullName: 'owner/a' }]);
    });

    it('rejects an Actor given without its full name, also by its raw ID only', () => {
        expect(() => parseTestTargets('[{"actorRawId":"rawIdOfOwnerA0000"}]')).toThrow('actorFullName');
        expect(() => parseTestTargets('[{"actorFullName":"rawIdOfOwnerA0000"}]')).toThrow(
            "Expected the Actor's full name, as owner/name",
        );
    });

    it('rejects a dry-run plan, which built nothing', () => {
        expect(() => parseTestTargets(JSON.stringify({ dryRun: true, builds: [build] }))).toThrow('is a dry-run plan');
    });

    it('rejects empty input and input that is not Actors', () => {
        expect(() => parseTestTargets('')).toThrow('Expected the Actors to test as JSON on stdin, got nothing');
        expect(() => parseTestTargets('{"actors":[]}')).toThrow('is not the Actors to test');
        expect(() => parseTestTargets('[{"buildNumber":"0.99.1"}]')).toThrow('actorFullName');
        expect(() => parseTestTargets('{oops')).toThrow('not valid JSON');
    });
});

describe('parseNotifyInput', () => {
    const commit = { sha: '1'.repeat(40), author: 'Dev<dev@example.com>', date: 'Date', message: 'feat: foo' };
    const report = {
        kind: 'test-report',
        version: 2,
        success: true,
        summary: { total: 0, passed: 0, failed: 0, skipped: 0 },
        tests: [],
        errors: [],
    };

    it('reads the output of test', () => {
        expect(parseNotifyInput(JSON.stringify(report))).toStrictEqual({ kind: 'tests', report });
    });

    it('reads what changed from a get-affected-actors document, ignoring the rest', () => {
        const document = {
            version: 1,
            ref: 'master',
            head: '1'.repeat(40),
            commits: [commit],
            changedFiles: ['src/main.ts'],
            changelog: '- Added foo',
            functionallyChangedActors: [{ actorFullName: 'owner/a' }],
            cosmeticallyChangedActors: [],
        };
        expect(parseNotifyInput(JSON.stringify(document))).toStrictEqual({
            kind: 'release',
            changes: { commits: [commit], changelog: '- Added foo' },
        });
    });

    it('rejects empty input, which is what a failed command earlier in a pipe leaves behind', () => {
        expect(() => parseNotifyInput('')).toThrow(
            'Expected the output of test or get-affected-actors as JSON on stdin, got nothing',
        );
    });

    it('rejects input that is neither, e.g. raw vitest JSON or builds', () => {
        expect(() => parseNotifyInput('{"success":true,"testResults":[]}')).toThrow(
            'is not the output of test or get-affected-actors',
        );
        expect(() => parseNotifyInput('[]')).toThrow('is not the output of test or get-affected-actors');
        // A report is told by its kind, not by looking like one
        expect(() => parseNotifyInput('{"tests":[],"summary":{}}')).toThrow(
            'is not the output of test or get-affected-actors',
        );
    });

    it('says which document it took a malformed input for', () => {
        expect(() => parseNotifyInput('{"kind":"test-report","tests":[]}')).toThrow('is not the output of test (');
        expect(() => parseNotifyInput('{"commits":[]}')).toThrow('is not the output of get-affected-actors (');
    });
});
