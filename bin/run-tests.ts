import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';

import { ApifyClient } from 'apify-client';

import { BUILD_STATUS_DIR_ENV_VAR } from '../lib/wait-for-build.js';
import { withTestTokens } from './actor-ids.js';
import { BuildDidNotSucceedError, waitForBuildToSucceed } from './build-progress.js';
import {
    assertSupportedLib,
    findPackageDir,
    installedLibsHaveFeature,
    LIB_WAITS_FOR_BUILDS_FEATURE,
    readPackageJson,
} from './lib-compat.js';
import { logger } from './logger.js';
import type { TestTarget } from './stdin-input.js';
import { resolveTestFilesGlob } from './test-files-glob.js';
import {
    failedRunReport,
    logTestReport,
    requireTestsToRun,
    type TestReport,
    toTestReport,
    type VitestJsonReport,
} from './test-report.js';
import { readTestTokenEnvVars } from './utils/config/load-config.js';

/**
 * Finds the vitest the repository installed. The CLI ships as a bundle that runs outside the repository's
 * `node_modules`, so the tests keep the vitest (and the lib) version the repository locked. Read from `package.json`
 * because vitest's exports don't expose its bin.
 */
const resolveVitestBin = async (cwd: string): Promise<string> => {
    const packageDir = findPackageDir(cwd, 'vitest');
    if (!packageDir) throw new Error(`vitest is not installed in ${cwd}, install the repository's dependencies first`);
    const { bin } = await readPackageJson(packageDir);
    return path.join(packageDir, typeof bin === 'string' ? bin : bin.vitest);
};

/**
 * Turns the glob into vitest filters. Vitest filters are parts of a file path, not globs, so the glob is resolved here.
 * The filters are the folders that hold only matched files and the other matched files one by one, so the command
 * line stays short. They go to vitest as absolute paths. Vitest also matches their path relative to the root anywhere
 * in a test file's path, so a copy at `dist/test/platform/a.test.ts` would run too. Vitest doesn't exclude `dist`
 * by default, so `test` excludes it, see `runTests`.
 */
const resolveVitestFilters = async (testFilesGlob: string, cwd: string): Promise<string[]> => {
    const { files, paths } = await resolveTestFilesGlob(testFilesGlob, cwd);
    // Without filters vitest would run every test of the repo
    if (files.length === 0) {
        throw new Error(
            `No files match --test-files-glob "${testFilesGlob}". The glob is relative to the repo root, e.g. "test/platform/**".`,
        );
    }
    logger.info(`Running the ${files.length} file(s) that match --test-files-glob "${testFilesGlob}"`);
    logger.debug(`Files: ${files.join(', ')}`);
    // Vitest compares against real paths, and cwd can be a symlink (e.g. /tmp on macOS). join keeps a folder's
    // trailing slash, which stops `test/platform/daily/` from also matching `test/platform/daily-without-pr/`.
    const root = await fs.realpath(cwd);
    return paths.map((filePath) => path.join(root, filePath));
};

type TargetWithToken = ReturnType<typeof withTestTokens>[number];

const isUnfinished = ({ finished, buildId }: TargetWithToken) => finished === false && buildId !== undefined;

/** Waits for one build `build --wait-until docker-build` printed unfinished, with the token its tests run with. */
const waitForTargetBuild = async (
    { actorFullName, buildId, buildNumber, testTokenEnvVar }: TargetWithToken,
    env: NodeJS.ProcessEnv,
): Promise<void> => {
    const token = testTokenEnvVar && env[testTokenEnvVar];
    if (!token) {
        throw new BuildDidNotSucceedError(
            `[${actorFullName}]: Can't wait for build ${buildNumber} to finish: the Actor has no test token set.`,
            'NOT-FOUND',
        );
    }
    await waitForBuildToSucceed(new ApifyClient({ token }).build(buildId!), {
        actorFullName,
        buildId: buildId!,
        buildNumber: buildNumber ?? buildId!,
    });
};

/**
 * Waits for the builds `build --wait-until docker-build` printed before they finished, each with the token its tests run
 * with, the only one this step has. Throws when one doesn't succeed. For a lib that can't wait itself.
 */
export const waitForUnfinishedBuilds = async (
    targets: TargetWithToken[],
    env: NodeJS.ProcessEnv = process.env,
): Promise<void> => {
    await Promise.all(targets.filter(isUnfinished).map(async (target) => waitForTargetBuild(target, env)));
};

/**
 * Written whole and then renamed, so the lib never reads half a file. A failed write is only logged: the tests then
 * time out waiting, and `test` still reports the build.
 */
const writeBuildStatus = async (statusDir: string, buildId: string, status: { status: string; message?: string }) => {
    const filePath = path.join(statusDir, `${buildId}.json`);
    try {
        await fs.writeFile(`${filePath}.tmp`, JSON.stringify(status));
        await fs.rename(`${filePath}.tmp`, filePath);
    } catch (error) {
        logger.error(`Could not write the result of build ${buildId} for the tests: ${(error as Error).message}`);
    }
};

/**
 * Watches the unfinished builds while the tests run, for a lib that waits itself. Each build's result goes to
 * `<statusDir>/<buildId>.json`, which the tests waiting for it read, so only `test` asks the platform, and a failed
 * build's log is printed once, here. Resolves with an error message for each build that didn't succeed, never rejects.
 */
export const watchUnfinishedBuilds = async (
    targets: TargetWithToken[],
    statusDir: string,
    env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> => {
    const results = await Promise.all(
        targets.filter(isUnfinished).map(async (target) => {
            try {
                await waitForTargetBuild(target, env);
                await writeBuildStatus(statusDir, target.buildId!, { status: 'SUCCEEDED' });
                return undefined;
            } catch (error) {
                const { message } = error as Error;
                const status = error instanceof BuildDidNotSucceedError ? error.status : 'NOT-FOUND';
                await writeBuildStatus(statusDir, target.buildId!, {
                    status,
                    // A build that ran has its log in the output of `test`, the other reasons need saying
                    message: status === 'NOT-FOUND' ? message : 'its build log is in the output of `test`',
                });
                logger.error(message);
                return message;
            }
        }),
    );
    return results.filter((message) => message !== undefined);
};

interface RunTestsOptions {
    /** Glob from the repo root (`cwd`) of the test files to run, e.g. `test/platform/**` */
    testFilesGlob: string;
    /** The Actors to test, each with its build or, without one, its default build */
    targets: TestTarget[];
    /** Keeps vitest's own JSON report there, e.g. to upload it */
    vitestOutputFile?: string;
    /** Vitest reporters to add to the default one and the JSON one the report is read from, e.g. `github-actions` */
    reporters?: string[];
    cwd?: string;
}

/**
 * Runs the repository's vitest on the given builds and returns what happened as a `TestReport`. Vitest's own output
 * goes to stderr, so stdout stays free for the report. A failing test or a crashing vitest is a failed report, not
 * an error: the report is how the failure gets to `notify`.
 */
export const runTests = async ({
    testFilesGlob,
    targets,
    vitestOutputFile,
    reporters = [],
    cwd = process.cwd(),
}: RunTestsOptions): Promise<TestReport> => {
    const vitestBin = await resolveVitestBin(cwd);
    await assertSupportedLib(cwd);
    const vitestFilters = await resolveVitestFilters(testFilesGlob, cwd);
    // Each Actor's tests run with the token the config names for it
    const targetsWithTokens = withTestTokens(targets, { testTokenEnvVars: await readTestTokenEnvVars() });
    // Builds `build --wait-until docker-build` printed unfinished: a lib that can wait starts each Actor's tests once
    // its build succeeded, while `test` watches the builds. Otherwise, `test` waits for all of them first.
    const hasUnfinishedBuilds = targetsWithTokens.some(isUnfinished);
    const libWaits = hasUnfinishedBuilds && (await installedLibsHaveFeature(cwd, LIB_WAITS_FOR_BUILDS_FEATURE));
    if (hasUnfinishedBuilds && !libWaits) {
        try {
            await waitForUnfinishedBuilds(targetsWithTokens);
        } catch (error) {
            const report = failedRunReport((error as Error).message);
            logTestReport(report);
            return report;
        }
    }
    // A lib that can't wait must not see `finished`, those builds have finished by now
    const actorBuilds = libWaits
        ? targetsWithTokens
        : targetsWithTokens.map(({ finished: _finished, ...target }) => target);
    const buildStatusDir = libWaits ? await fs.mkdtemp(path.join(os.tmpdir(), 'apify-test-tools-builds-')) : null;
    const buildWatch = buildStatusDir ? watchUnfinishedBuilds(targetsWithTokens, buildStatusDir) : null;
    let report: TestReport;
    let buildErrors: string[] = [];
    try {
        report = await runVitest({
            vitestBin,
            vitestFilters,
            actorBuilds,
            targets,
            vitestOutputFile,
            reporters,
            cwd,
            buildStatusDir,
        });
    } finally {
        // Also when Vitest couldn't start: the folder goes only once nothing writes to it any more
        if (buildWatch) buildErrors = await buildWatch;
        if (buildStatusDir) await fs.rm(buildStatusDir, { recursive: true, force: true });
    }
    if (buildErrors.length === 0) return report;
    // A build no test ran on still fails the run, since the workflow stores the builds as tested
    return { ...report, success: false, errors: [...report.errors, ...buildErrors] };
};

type RunVitestOptions = {
    vitestBin: string;
    vitestFilters: string[];
    actorBuilds: TargetWithToken[];
    targets: TestTarget[];
    vitestOutputFile?: string;
    reporters: string[];
    cwd: string;
    buildStatusDir: string | null;
};

const runVitest = async ({
    vitestBin,
    vitestFilters,
    actorBuilds,
    targets,
    vitestOutputFile,
    reporters,
    cwd,
    buildStatusDir,
}: RunVitestOptions): Promise<TestReport> => {
    const tempDir = vitestOutputFile ? null : await fs.mkdtemp(path.join(os.tmpdir(), 'apify-test-tools-'));
    const outputFile = path.resolve(cwd, vitestOutputFile ?? path.join(tempDir!, 'vitest-report.json'));
    // A report left over from an earlier run must not pass for this one's
    await fs.rm(outputFile, { force: true });

    // Stdin is the only source of what to test, so whatever the caller's environment holds doesn't leak into the tests
    const env = { ...process.env };
    // Vitest writes to a pipe, so it would drop colors that the terminal it ends up in shows
    if (process.stderr.isTTY && env.FORCE_COLOR === undefined && env.NO_COLOR === undefined) env.FORCE_COLOR = '1';
    // The lib runs the tests of the Actors listed here, each on the build given, or on its default build without one,
    // with the token in the env var named with it
    env.ACTOR_BUILDS = JSON.stringify(actorBuilds);
    // Where the lib reads the results of the builds its tests wait for, see watchUnfinishedBuilds
    if (buildStatusDir) env[BUILD_STATUS_DIR_ENV_VAR] = buildStatusDir;
    else delete env[BUILD_STATUS_DIR_ENV_VAR];
    const described = actorBuilds.map(
        ({ actorFullName, buildNumber, testTokenEnvVar }) =>
            `${actorFullName} (${buildNumber ?? 'default build'}, ${testTokenEnvVar ?? 'no own token'})`,
    );
    logger.info(`Testing ${targets.length} Actor(s): ${described.join(', ') || 'none'}`);

    const args = [
        vitestBin,
        'run',
        ...vitestFilters,
        '--reporter=default',
        '--reporter=json',
        ...reporters.map((reporter) => `--reporter=${reporter}`),
        `--outputFile.json=${outputFile}`,
        // Platform tests mostly wait on Actor runs, not on the CPU, so they run far more at once than vitest's defaults
        '--maxConcurrency=20',
        '--fileParallelism',
        '--maxWorkers=100',
        // The filters match a compiled copy of the tests too, which vitest doesn't exclude on its own.
        // Added to the repository's own `exclude`, not in place of it.
        '--exclude=**/dist/**',
    ];
    logger.debug(`Running vitest: ${args.join(' ')}`);

    try {
        const exitCode = await spawnVitest(args, { cwd, env });
        let vitestReport: VitestJsonReport;
        try {
            vitestReport = JSON.parse(await fs.readFile(outputFile, 'utf8'));
        } catch (error) {
            logger.debug(`Could not read the vitest report: ${(error as Error).message}`);
            const report = failedRunReport(
                `Vitest exited with code ${exitCode} without a report, see its output above`,
            );
            logTestReport(report);
            return report;
        }
        const report = requireTestsToRun(toTestReport(vitestReport, { cwd, exitCode }), actorBuilds);
        logTestReport(report);
        return report;
    } finally {
        if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
    }
};

/** Resolves with vitest's exit code. Signals we get (a cancelled CI job) are passed on, so vitest can clean up. */
const spawnVitest = async (args: string[], { cwd, env }: { cwd: string; env: NodeJS.ProcessEnv }) =>
    new Promise<number>((resolve, reject) => {
        // Vitest's stdout goes to our stderr: stdout is reserved for the report. It is piped through us rather than
        // handed over, to leave out the JSON reporter's note about the temporary file it wrote.
        const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 2] });
        createInterface({ input: child.stdout!, crlfDelay: Infinity }).on('line', (line) => {
            if (!line.startsWith('JSON report written to ')) process.stderr.write(`${line}\n`);
        });
        const forward = (signal: NodeJS.Signals) => child.kill(signal);
        process.on('SIGINT', forward);
        process.on('SIGTERM', forward);
        const cleanup = () => {
            process.off('SIGINT', forward);
            process.off('SIGTERM', forward);
        };
        child.on('error', (error) => {
            cleanup();
            reject(new Error(`Failed to start vitest: ${error.message}`));
        });
        child.on('close', (code, signal) => {
            cleanup();
            if (signal) logger.warn(`Vitest was stopped by ${signal}`);
            resolve(code ?? 1);
        });
    });
