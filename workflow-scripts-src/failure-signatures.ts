/**
 * Matches failing tests to the open issues that cover them without a model. Each failure has a signature, a hash of
 * its test name and first failure line with run-specific values stripped, and issues keep the signatures they cover
 * in a hidden marker at the end of their body. Run from actions/github-script, which passes `github`, `context` and
 * `core`.
 */

import { createHash } from 'node:crypto';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { stripVTControlCharacters } from 'node:util';

const MARKER = 'platform-test-signatures';
const MARKER_PATTERN = new RegExp(`<!-- ${MARKER} (\\[.*?\\]) -->`);
const SIGNATURE_LENGTH = 16;
const SIGNATURE_PATTERN = new RegExp(`^[\\da-f]{${SIGNATURE_LENGTH}}$`);
const MAX_SIGNATURES = 200;
const TRUSTED_AUTHORS = ['OWNER', 'MEMBER', 'COLLABORATOR'];

export const OUTSIDE_TESTS = '(outside any test)';

export interface MatchedFailure {
    test: string;
    signature: string;
    issues: number[];
}

type RepoParams = { owner: string; repo: string };
type OpenIssuesParams = RepoParams & { state: 'open'; per_page: number };
type Issue = {
    number: number;
    state: string;
    body?: string | null;
    pull_request?: unknown;
    author_association?: string;
    user?: { type?: string } | null;
};

export interface GitHubClient {
    rest: {
        repos: {
            get(params: RepoParams): Promise<{ data: { private: boolean } }>;
        };
        issues: {
            listForRepo(params: OpenIssuesParams): Promise<{ data: Issue[] }>;
            get(params: RepoParams & { issue_number: number }): Promise<{ data: Issue }>;
            update(params: RepoParams & { issue_number: number; body: string }): Promise<unknown>;
        };
    };
    paginate<Item>(
        method: (params: OpenIssuesParams) => Promise<{ data: Item[] }>,
        params: OpenIssuesParams,
    ): Promise<Item[]>;
}

interface Core {
    info(message: string): void;
    warning(message: string): void;
    setOutput(name: string, value: string): void;
}

type ScriptParams = { github: GitHubClient; context: { repo: RepoParams }; core: Core };

export function normalizeMessage(message: string): string {
    return stripVTControlCharacters(message)
        .replace(/https?:\/\/\S+/g, '<url>')
        .replace(/\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?/g, '<time>')
        .replace(/\b[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b/gi, '<id>')
        .replace(/\b(?=[a-z\d]*\d)(?=[a-z\d]*[a-z])[a-z\d]{17}\b/gi, '<id>')
        .replace(/\b(?=[\da-f]*[a-f])(?=[\da-f]*\d)[\da-f]{8,}\b/gi, '<hex>')
        .replace(/\d+(\.\d+)?/g, '<n>')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 300);
}

export function signatureOf(test: string, message: string): string {
    return createHash('sha256')
        .update(`${test}\n${normalizeMessage(message)}`)
        .digest('hex')
        .slice(0, SIGNATURE_LENGTH);
}

type Report = { tests?: { name: string; status: string; failureMessages?: string[] }[]; errors?: string[] };

export function failuresFromReport(report: Report) {
    const failedTests = (report.tests ?? [])
        .filter((test) => test.status === 'failed')
        .map((test) => ({ test: test.name, message: test.failureMessages?.[0] ?? '' }));
    const errors = (report.errors ?? []).map((message) => ({ test: OUTSIDE_TESTS, message }));
    return [...failedTests, ...errors].map(({ test, message }) => ({ test, signature: signatureOf(test, message) }));
}

export function parseSignatures(body: string | null | undefined): string[] {
    const match = body?.match(MARKER_PATTERN);
    if (!match) return [];
    try {
        const parsed: unknown = JSON.parse(match[1]);
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((item): item is string => typeof item === 'string' && SIGNATURE_PATTERN.test(item));
    } catch {
        return [];
    }
}

export function withSignatures(body: string | null | undefined, signatures: string[]): string {
    const merged = [...new Set([...parseSignatures(body), ...signatures])].slice(-MAX_SIGNATURES);
    const marker = `<!-- ${MARKER} ${JSON.stringify(merged)} -->`;
    if (!body) return marker;
    return MARKER_PATTERN.test(body) ? body.replace(MARKER_PATTERN, marker) : `${body}\n\n${marker}`;
}

/**
 * Issues whose body only the team can have written: any issue in a private repo, else ones opened by a bot or by the
 * repo's owners, members or collaborators. Elsewhere anybody could plant signatures to silence a failure.
 */
export function isTrustedIssue(
    issue: Pick<Issue, 'pull_request' | 'author_association' | 'user'>,
    isPrivateRepo: boolean,
): boolean {
    return (
        !issue.pull_request &&
        (isPrivateRepo || issue.user?.type === 'Bot' || TRUSTED_AUTHORS.includes(issue.author_association ?? ''))
    );
}

function addTo<Key, Value>(map: Map<Key, Value[]>, key: Key, value: Value) {
    map.set(key, [...(map.get(key) ?? []), value]);
}

export function matchFailures(
    failures: Omit<MatchedFailure, 'issues'>[],
    trustedIssues: Pick<Issue, 'number' | 'body'>[],
) {
    const issuesBySignature = new Map<string, number[]>();
    for (const issue of trustedIssues) {
        for (const signature of parseSignatures(issue.body)) addTo(issuesBySignature, signature, issue.number);
    }

    const matched: MatchedFailure[] = failures.map((failure) => ({
        ...failure,
        issues: issuesBySignature.get(failure.signature) ?? [],
    }));
    const knownIssues = [...new Set(matched.flatMap((failure) => failure.issues))];
    const unmatched = matched.filter((failure) => failure.issues.length === 0);
    const knownRefs = knownIssues.map((n) => `#${n}`).join(', ');

    const isPartlyKnown = knownIssues.length > 0 && unmatched.length > 0;
    const unmatchedTests = [...new Set(unmatched.map((failure) => failure.test))];
    const note = isPartlyKnown
        ? [
              `Open issues ${knownRefs} already cover the other failures, so check only these failing tests:`,
              ...unmatchedTests.map((test) => `- ${test}`),
          ].join('\n')
        : undefined;

    return { matched, knownIssues, allKnown: unmatched.length === 0, note };
}

async function readJson(path: string): Promise<unknown> {
    try {
        return JSON.parse(await readFile(path, 'utf8'));
    } catch {
        return undefined;
    }
}

export async function matchKnownFailures({
    github,
    context,
    core,
    reportPath,
    matchesPath,
    duplicatesPath,
}: ScriptParams & { reportPath: string; matchesPath: string; duplicatesPath: string }) {
    const report = (await readJson(reportPath)) as Report | undefined;
    if (!report) {
        core.warning(`Could not read the test report at ${reportPath}`);
        return;
    }
    const failures = failuresFromReport(report);
    if (failures.length === 0) {
        core.info('The test report lists no failures to match');
        return;
    }

    const openIssues = await github.paginate(github.rest.issues.listForRepo, {
        ...context.repo,
        state: 'open',
        per_page: 100,
    });
    const { data: repo } = await github.rest.repos.get(context.repo);

    const trustedIssues = openIssues.filter((issue) => isTrustedIssue(issue, repo.private));
    const { matched, knownIssues, allKnown, note } = matchFailures(failures, trustedIssues);

    await writeFile(matchesPath, JSON.stringify(matched));
    if (knownIssues.length > 0) await appendFile(duplicatesPath, knownIssues.map((n) => `${n}\n`).join(''));
    core.setOutput('all-known', String(allKnown));
    if (note) core.setOutput('note', note);
    const knownCount = matched.filter((failure) => failure.issues.length > 0).length;
    const coveredBy = knownIssues.length > 0 ? ` (${knownIssues.map((n) => `#${n}`).join(', ')})` : '';
    core.info(`${knownCount} of ${matched.length} failures match open issues${coveredBy}`);
}

type DedupeAnswer = { issues?: unknown; tests?: unknown };

function readTestsByIssue(answer: DedupeAnswer | undefined): Map<number, string[]> {
    const testsByIssue = new Map<number, string[]>();
    const tests = answer?.tests;
    const isObject = typeof tests === 'object' && tests !== null;
    if (!isObject) return testsByIssue;
    for (const [key, names] of Object.entries(tests)) {
        const issueNumber = Number(key.replace(/^#/, ''));
        const isValid = Number.isInteger(issueNumber) && issueNumber > 0 && Array.isArray(names);
        if (isValid)
            testsByIssue.set(
                issueNumber,
                names.filter((name) => typeof name === 'string'),
            );
    }
    return testsByIssue;
}

export function signaturesToRecord(
    failures: MatchedFailure[],
    answer: DedupeAnswer | undefined,
    newIssueNumber?: number,
): Map<number, string[]> {
    const testsByIssue = readTestsByIssue(answer);

    const unmatched = failures.filter((failure) => failure.issues.length === 0);
    const knownIssues = new Set(failures.flatMap((failure) => failure.issues));
    const newlyNamedIssues = (Array.isArray(answer?.issues) ? answer.issues : [])
        .map(Number)
        .filter((issueNumber) => !knownIssues.has(issueNumber));
    const canFallBackToNewIssue = newlyNamedIssues.every((issueNumber) => testsByIssue.has(issueNumber));
    const fallbackIssue = canFallBackToNewIssue ? newIssueNumber : undefined;

    const signaturesByIssue = new Map<number, string[]>();
    for (const failure of unmatched) {
        const isNameUnique = unmatched.filter((other) => other.test === failure.test).length === 1;
        const namedIssue = [...testsByIssue].find(([, tests]) => tests.includes(failure.test))?.[0];
        const issueNumber = isNameUnique ? (namedIssue ?? fallbackIssue) : undefined;
        if (issueNumber !== undefined) addTo(signaturesByIssue, issueNumber, failure.signature);
    }
    return signaturesByIssue;
}

export async function recordSignatures({
    github,
    context,
    core,
    matchesPath,
    dedupePath,
    newIssueNumber,
}: ScriptParams & { matchesPath: string; dedupePath: string; newIssueNumber?: number }) {
    const failures = (await readJson(matchesPath)) as MatchedFailure[] | undefined;
    if (!failures) return;
    const answer = (await readJson(dedupePath)) as DedupeAnswer | undefined;
    const signaturesByIssue = signaturesToRecord(failures, answer, newIssueNumber);
    if (signaturesByIssue.size === 0) return;

    const { data: repo } = await github.rest.repos.get(context.repo);
    for (const [issueNumber, signatures] of signaturesByIssue) {
        try {
            const { data: issue } = await github.rest.issues.get({ ...context.repo, issue_number: issueNumber });
            const canHoldSignatures = issue.state === 'open' && isTrustedIssue(issue, repo.private);
            if (!canHoldSignatures) {
                core.warning(
                    `#${issueNumber} isn't an open issue from this repo's team, so no signatures are recorded`,
                );
                continue;
            }
            await github.rest.issues.update({
                ...context.repo,
                issue_number: issueNumber,
                body: withSignatures(issue.body, signatures),
            });
            core.info(`Recorded ${signatures.length} failure signature(s) on #${issueNumber}`);
        } catch (error) {
            core.warning(`Could not record the failure signatures on #${issueNumber}: ${(error as Error).message}`);
        }
    }
}
