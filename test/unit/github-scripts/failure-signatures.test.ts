import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type * as FailureSignatures from '../../../workflow-scripts-src/failure-signatures.js';

const BUNDLE = new URL('../../../.github/scripts/failure-signatures.mjs', import.meta.url).href;

const {
    OUTSIDE_TESTS,
    failuresFromReport,
    matchKnownFailures,
    normalizeMessage,
    parseSignatures,
    recordSignatures,
    signatureOf,
    withSignatures,
}: typeof FailureSignatures = await import(BUNDLE);

describe('normalizeMessage', () => {
    it('strips what changes between runs', () => {
        const message =
            '\x1b[31mError: Run MyQAh2TyNCVkMW8yO failed at 2026-11-30T13:48:34Z after 12.5 s, ' +
            'see https://console.apify.com/view/runs/MyQAh2TyNCVkMW8yO ' +
            '(request 3f9a2b7c1d, trace 123e4567-e89b-12d3-a456-426614174000)\x1b[39m';

        expect(normalizeMessage(message)).toBe(
            'Error: Run <id> failed at <time> after <n> s, see <url> (request <hex>, trace <id>)',
        );
    });
});

describe('signatureOf', () => {
    it('is the same for one failure in different runs and differs per test', () => {
        const signature = signatureOf('test', 'Expected 5 items, got 3 in run abcdefghij1234567');

        expect(signatureOf('test', 'Expected 7 items, got 0 in run 1234567abcdefghij')).toBe(signature);
        expect(signatureOf('other test', 'Expected 5 items, got 3 in run abcdefghij1234567')).not.toBe(signature);
    });
});

describe('failuresFromReport', () => {
    it('takes the failed tests and the errors outside them', () => {
        const report = {
            tests: [
                { name: 'passes', status: 'passed', failureMessages: [] },
                { name: 'fails', status: 'failed', failureMessages: ['first', 'second'] },
                { name: 'fails without a message', status: 'failed' },
            ],
            errors: ['Vitest crashed'],
        };

        expect(failuresFromReport(report)).toStrictEqual([
            { test: 'fails', signature: signatureOf('fails', 'first') },
            { test: 'fails without a message', signature: signatureOf('fails without a message', '') },
            { test: OUTSIDE_TESTS, signature: signatureOf(OUTSIDE_TESTS, 'Vitest crashed') },
        ]);
    });
});

describe('parseSignatures', () => {
    it('reads the signatures from the marker, dropping anything else', () => {
        const body = 'Summary\n\n<!-- platform-test-signatures ["0123456789abcdef", 5, "x"] -->';

        expect(parseSignatures(body)).toStrictEqual(['0123456789abcdef']);
    });

    it.each([
        ['has no marker', 'Summary'],
        ['is empty', null],
        ['has a broken marker', '<!-- platform-test-signatures [oops] -->'],
        ['has a marker without a list', '<!-- platform-test-signatures {"a":1} -->'],
    ])('returns nothing when the body %s', (_, body) => {
        expect(parseSignatures(body)).toStrictEqual([]);
    });
});

describe('withSignatures', () => {
    const first = '0123456789abcdef';
    const second = 'fedcba9876543210';

    it('appends the marker, then merges into it', () => {
        const body = withSignatures('Summary', [first]);

        expect(withSignatures(body, [second, first])).toBe(
            `Summary\n\n<!-- platform-test-signatures ["${first}","${second}"] -->`,
        );
    });

    it('keeps the newest 200 signatures', () => {
        const signatures = Array.from({ length: 201 }, (_, index) => index.toString(16).padStart(16, '0'));

        expect(parseSignatures(withSignatures('', signatures))).toStrictEqual(signatures.slice(1));
    });
});

describe('matchKnownFailures and recordSignatures', () => {
    type FakeIssue = {
        number: number;
        state: string;
        body: string | null;
        author_association?: string;
        user?: { type: string };
        pull_request?: object;
    };

    const context = { repo: { owner: 'my-org', repo: 'my-repo' } };
    const detail = signatureOf('detail', 'Blocked after 3 retries');
    const search = signatureOf('search', 'Expected 10 items, got 0');
    const marker = (...signatures: string[]) => `<!-- platform-test-signatures ${JSON.stringify(signatures)} -->`;
    const issue = (number: number, body: string | null, extra: Partial<FakeIssue> = {}): FakeIssue => ({
        number,
        state: 'open',
        body,
        author_association: 'MEMBER',
        ...extra,
    });

    function fakeGitHub(
        issues: FakeIssue[],
        { updateError, isPrivate = false }: { updateError?: Error; isPrivate?: boolean } = {},
    ) {
        const repoIssues = structuredClone(issues);
        const client: FailureSignatures.GitHubClient = {
            rest: {
                repos: { get: async () => ({ data: { private: isPrivate } }) },
                issues: {
                    listForRepo: async () => ({ data: repoIssues.filter((candidate) => candidate.state === 'open') }),
                    get: async ({ issue_number: issueNumber }) => ({
                        data: repoIssues.find((candidate) => candidate.number === issueNumber)!,
                    }),
                    update: async ({ issue_number: issueNumber, body }) => {
                        if (updateError) throw updateError;
                        repoIssues.find((candidate) => candidate.number === issueNumber)!.body = body;
                    },
                },
            },
            paginate: async (method, params) => (await method(params)).data,
        };
        return { client, issues: repoIssues };
    }

    function fakeCore() {
        const outputs: Record<string, string> = {};
        const warnings: string[] = [];
        const core = {
            info: () => undefined,
            warning: (message: string) => warnings.push(message),
            setOutput: (name: string, value: string) => {
                outputs[name] = value;
            },
        };
        return { core, outputs, warnings };
    }

    let dir: string;
    let paths: { reportPath: string; matchesPath: string; duplicatesPath: string; dedupePath: string };

    beforeEach(async () => {
        dir = await mkdtemp(path.join(tmpdir(), 'failure-signatures-'));
        paths = {
            reportPath: path.join(dir, 'test-report.json'),
            matchesPath: path.join(dir, 'matches.json'),
            duplicatesPath: path.join(dir, 'duplicate-of.txt'),
            dedupePath: path.join(dir, 'dedupe.json'),
        };
        const report = {
            tests: [
                { name: 'detail', status: 'failed', failureMessages: ['Blocked after 3 retries'] },
                { name: 'search', status: 'failed', failureMessages: ['Expected 10 items, got 0'] },
            ],
        };
        await writeFile(paths.reportPath, JSON.stringify(report));
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    const match = async (github: FailureSignatures.GitHubClient) => {
        const fake = fakeCore();
        await matchKnownFailures({ github, context, core: fake.core, ...paths });
        return fake;
    };

    const record = async (github: FailureSignatures.GitHubClient, newIssueNumber?: number) => {
        const fake = fakeCore();
        await recordSignatures({ github, context, core: fake.core, ...paths, newIssueNumber });
        return fake;
    };

    const answer = async (dedupe: object) => writeFile(paths.dedupePath, JSON.stringify(dedupe));

    it('matches every failure to the open issues that recorded it', async () => {
        const { client } = fakeGitHub([issue(1, `Blocked\n\n${marker(detail)}`), issue(2, marker(search))]);

        const { outputs } = await match(client);

        expect(outputs).toStrictEqual({ 'all-known': 'true' });
        expect(await readFile(paths.duplicatesPath, 'utf8')).toBe('1\n2\n');
    });

    it('lists the failing tests left when only some match', async () => {
        const { client } = fakeGitHub([issue(1, marker(detail))]);

        const { outputs } = await match(client);

        expect(outputs).toStrictEqual({
            'all-known': 'false',
            note: 'Open issues #1 already cover the other failures, so check only these failing tests:\n- search',
        });
    });

    it('ignores pull requests and issues from outside the team', async () => {
        const { client } = fakeGitHub([
            issue(1, marker(detail, search), { author_association: undefined }),
            issue(2, marker(detail, search), { pull_request: {} }),
        ]);

        const { outputs } = await match(client);

        expect(outputs).toStrictEqual({ 'all-known': 'false' });
    });

    it.each([
        ['the report is unreadable', 'not json', 1],
        ['the report lists no failures', '{"errors":[]}', 0],
    ])('matches nothing when %s', async (_, report, warningCount) => {
        await writeFile(paths.reportPath, report);

        const { outputs, warnings } = await match(fakeGitHub([]).client);

        expect(outputs).toStrictEqual({});
        expect(warnings).toHaveLength(warningCount);
    });

    it('records the failures the check named on its issue and the rest on the new issue', async () => {
        const { client, issues } = fakeGitHub([
            issue(1, 'Blocked'),
            issue(3, 'New issue', { author_association: undefined, user: { type: 'Bot' } }),
        ]);
        await match(client);
        await answer({ issues: [1], tests: { '#1': ['detail'] }, uncovered: 'search' });

        await record(client, 3);

        expect(issues.map((candidate) => candidate.body)).toStrictEqual([
            `Blocked\n\n${marker(detail)}`,
            `New issue\n\n${marker(search)}`,
        ]);
    });

    it('records nothing on the new issue when the check named an issue without its tests', async () => {
        const { client, issues } = fakeGitHub([issue(1, 'Blocked'), issue(3, 'New issue')]);
        await match(client);
        await answer({ issues: [1], uncovered: 'search' });

        await record(client, 3);

        expect(issues.map((candidate) => candidate.body)).toStrictEqual(['Blocked', 'New issue']);
    });

    it('skips issues that are closed or from outside the team', async () => {
        const { client, issues } = fakeGitHub([
            issue(1, 'Old', { state: 'closed' }),
            issue(2, 'External', { author_association: 'NONE' }),
            issue(3, 'New'),
        ]);
        await match(client);
        await answer({ issues: [1, 2], tests: { '1': ['detail'], '2': ['search'], '-4': ['detail'] } });

        const { warnings } = await record(client, 3);

        expect(issues.map((candidate) => candidate.body)).toStrictEqual(['Old', 'External', 'New']);
        expect(warnings).toStrictEqual([
            "#1 isn't an open issue from this repo's team, so no signatures are recorded",
            "#2 isn't an open issue from this repo's team, so no signatures are recorded",
        ]);
    });

    it('warns when an update fails', async () => {
        const { client } = fakeGitHub([issue(3, 'New')], { updateError: new Error('Forbidden') });
        await match(client);

        const { warnings } = await record(client, 3);

        expect(warnings).toStrictEqual(['Could not record the failure signatures on #3: Forbidden']);
    });

    it('records nothing for failures that already matched', async () => {
        const { client, issues } = fakeGitHub([issue(1, marker(detail, search)), issue(3, 'New')]);
        await match(client);

        await record(client, 3);

        expect(issues.map((candidate) => candidate.body)).toStrictEqual([marker(detail, search), 'New']);
    });

    it('records nothing when matching never ran', async () => {
        const { client, issues } = fakeGitHub([issue(3, 'New')]);

        await record(client, 3);

        expect(issues[0].body).toBe('New');
    });

    it('trusts every issue in a private repo', async () => {
        const { client } = fakeGitHub([issue(1, marker(detail, search), { author_association: 'NONE' })], {
            isPrivate: true,
        });

        const { outputs } = await match(client);

        expect(outputs['all-known']).toBe('true');
    });

    it('still falls back to the new issue when the check also names an already matched issue', async () => {
        const { client, issues } = fakeGitHub([issue(1, marker(detail)), issue(3, 'New')]);
        await match(client);
        await answer({ issues: [1], uncovered: 'search' });

        await record(client, 3);

        expect(issues[1].body).toBe(`New\n\n${marker(search)}`);
    });

    it('records nothing for errors outside the tests when several failed at once', async () => {
        await writeFile(paths.reportPath, JSON.stringify({ errors: ['Import failed', 'Vitest crashed'] }));
        const { client, issues } = fakeGitHub([issue(1, 'Import'), issue(3, 'New')]);
        await match(client);
        await answer({ issues: [1], tests: { '1': [OUTSIDE_TESTS] }, uncovered: 'crash' });

        await record(client, 3);

        expect(issues.map((candidate) => candidate.body)).toStrictEqual(['Import', 'New']);
    });
});
