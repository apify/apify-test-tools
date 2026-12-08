import { describe, expect, it } from 'vitest';

import type * as FailureSignatures from '../../../workflow-scripts-src/failure-signatures.js';

const BUNDLE = new URL('../../../.github/scripts/failure-signatures.mjs', import.meta.url).href;

const {
    OUTSIDE_TESTS,
    failuresFromReport,
    isTrustedIssue,
    matchFailures,
    normalizeMessage,
    parseSignatures,
    signatureOf,
    signaturesToRecord,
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

it.each([
    ['status', 'Request failed with status code 403', 'Request failed with status code 500'],
    ['exit', 'Actor run failed with exit code 1', 'Actor run failed with exit code 137'],
])('keeps %s codes, which tell failures apart', (_, first, second) => {
    expect(normalizeMessage(first)).not.toBe(normalizeMessage(second));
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

describe('isTrustedIssue', () => {
    // The check reads only these fields; a real issue from the API has many more.
    const issue = (fields: { author_association: string; user?: { type: string }; pull_request?: object }) =>
        fields as unknown as Parameters<typeof isTrustedIssue>[0];

    it.each([
        ['trusts a member', issue({ author_association: 'MEMBER' }), false, true],
        ['trusts a bot', issue({ author_association: 'NONE', user: { type: 'Bot' } }), false, true],
        ['ignores anybody else', issue({ author_association: 'NONE' }), false, false],
        ['trusts anybody in a private repo', issue({ author_association: 'NONE' }), true, true],
        ['ignores pull requests', issue({ author_association: 'MEMBER', pull_request: {} }), true, false],
    ])('%s', (_, candidate, isPrivateRepo, expected) => {
        expect(isTrustedIssue(candidate, isPrivateRepo)).toBe(expected);
    });
});

const detail = { test: 'detail', signature: signatureOf('detail', 'Blocked after 3 retries') };
const search = { test: 'search', signature: signatureOf('search', 'Expected 10 items, got 0') };
const marker = (...signatures: string[]) => `<!-- platform-test-signatures ${JSON.stringify(signatures)} -->`;

describe('matchFailures', () => {
    it('matches every failure to the open issues that recorded it', () => {
        const issues = [
            { number: 1, body: `Blocked\n\n${marker(detail.signature)}` },
            { number: 2, body: marker(search.signature) },
        ];

        expect(matchFailures([detail, search], issues)).toStrictEqual({
            matched: [
                { ...detail, issues: [1] },
                { ...search, issues: [2] },
            ],
            knownIssues: [1, 2],
            allKnown: true,
            note: undefined,
            summary: '2 of 2 failures match open issues (#1, #2)',
        });
    });

    it('lists the failing tests left when only some match', () => {
        const { allKnown, note } = matchFailures([detail, search], [{ number: 1, body: marker(detail.signature) }]);

        expect(allKnown).toBe(false);
        expect(note).toBe(
            'Open issues #1 already cover the other failures, so check only these failing tests:\n- search',
        );
    });

    it('matches nothing on issues without signatures', () => {
        const { knownIssues, allKnown, note, summary } = matchFailures([detail], [{ number: 1, body: null }]);

        expect({ knownIssues, allKnown, note, summary }).toStrictEqual({
            knownIssues: [],
            allKnown: false,
            note: undefined,
            summary: '0 of 1 failures match open issues',
        });
    });
});

describe('signaturesToRecord', () => {
    const unmatched = (...failures: (typeof detail)[]) => failures.map((failure) => ({ ...failure, issues: [] }));

    it('records the failures the check named on its issue and the rest on the new issue', () => {
        const answer = { issues: [1], tests: { '#1': ['detail'] } };

        expect(signaturesToRecord(unmatched(detail, search), answer, 3)).toStrictEqual(
            new Map([
                [1, [detail.signature]],
                [3, [search.signature]],
            ]),
        );
    });

    it('records nothing on the new issue when the check named an issue without its tests', () => {
        const answer = { issues: [1] };

        expect(signaturesToRecord(unmatched(detail, search), answer, 3)).toStrictEqual(new Map());
    });

    it('records nothing on the new issue when the check misnames a test', () => {
        const answer = { issues: [1], tests: { '1': ['Detail'] } };

        expect(signaturesToRecord(unmatched(detail, search), answer, 3)).toStrictEqual(new Map());
    });

    it('still falls back to the new issue when the check also names an already matched issue', () => {
        const failures = [{ ...detail, issues: [1] }, ...unmatched(search)];

        expect(signaturesToRecord(failures, { issues: [1] }, 3)).toStrictEqual(new Map([[3, [search.signature]]]));
    });

    it('records nothing for failures that already matched', () => {
        const failures = [
            { ...detail, issues: [1] },
            { ...search, issues: [1] },
        ];

        expect(signaturesToRecord(failures, undefined, 3)).toStrictEqual(new Map());
    });

    it('ignores issue numbers in the answer that are not positive integers', () => {
        const answer = { issues: [], tests: { '-4': ['detail'], abc: ['search'] } };

        expect(signaturesToRecord(unmatched(detail, search), answer, 3)).toStrictEqual(
            new Map([[3, [detail.signature, search.signature]]]),
        );
    });

    it('records nothing for errors outside the tests when several failed at once', () => {
        const failures = unmatched(...failuresFromReport({ errors: ['Import failed', 'Vitest crashed'] }));
        const answer = { issues: [1], tests: { '1': [OUTSIDE_TESTS] } };

        expect(signaturesToRecord(failures, answer, 3)).toStrictEqual(new Map());
    });
});
