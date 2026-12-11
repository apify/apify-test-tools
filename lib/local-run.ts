import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { FileSystemDatasetClient, FileSystemKeyValueStoreClient } from '@crawlee/fs-storage-native';

import type { ActorSource } from '../bin/from-local-files/actor-source.js';
import { STATISTICS_KEY_PREFIXES } from './consts.js';
import { ADOPT_BARE_FILES, plainEnv } from './local-launcher.js';
import { MissingStatisticsError } from './missing-statistics-error.js';
import { type RunOutcome, sumStatistics } from './run-test-result.js';
import type { CrawlerStatistics, CrawlerStatisticsRecord, Dataset } from './types.js';

const execFileAsync = promisify(execFile);

const DEFAULT_TIMEOUT_SECS = 600;

/**
 * Writes the Actor's source into `<root>/app` and installs its dependencies there, the way its Dockerfile would:
 * with pnpm when `package.json` carries `pnpm.overrides` (npm would ignore them and install the published
 * packages instead of the pinned ones), with npm otherwise.
 */
export const prepareLocalActor = async (source: ActorSource, root: string): Promise<string> => {
    const appDir = path.join(root, 'app');
    for (const [name, content] of await source.files()) {
        const file = path.join(appDir, name);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, content);
    }

    const packageJson = JSON.parse(await readFile(path.join(appDir, 'package.json'), 'utf8')) as {
        pnpm?: { overrides?: object };
    };
    const [command, ...args] = packageJson.pnpm?.overrides
        ? ['pnpm', 'install', '--prod', '--no-frozen-lockfile']
        : ['npm', 'install', '--omit=dev', '--no-audit', '--no-fund'];
    await execFileAsync(command, args, { cwd: appDir, maxBuffer: 64 * 1024 * 1024 }).catch((error: unknown) => {
        const { stdout = '', stderr = '' } = error as { stdout?: string; stderr?: string };
        throw new Error(`Installing the Actor's dependencies with ${command} failed:\n${stdout}${stderr}`);
    });
    return appDir;
};

export interface LocalRunOptions {
    input?: unknown;
    /** Added to the environment of the Actor's process. */
    env?: Record<string, string>;
    /** The process is killed after this long and the run counts as timed out. */
    timeoutSecs?: number;
}

/**
 * Runs the Actor prepared in `appDir` as a process of this machine, off the platform: `npm start` with a plain
 * environment (see `plainEnv`), so the SDK uses its local storage, pointed at a fresh directory under `runsDir`.
 */
export const runLocally = async (
    appDir: string,
    runsDir: string,
    { input, env, timeoutSecs = DEFAULT_TIMEOUT_SECS }: LocalRunOptions = {},
): Promise<LocalRunResult> => {
    await mkdir(runsDir, { recursive: true });
    const storageDir = path.join(await mkdtemp(path.join(runsDir, 'run-')), 'storage');
    if (input !== undefined) {
        const defaultStore = path.join(storageDir, 'key_value_stores', 'default');
        await mkdir(defaultStore, { recursive: true });
        await writeFile(path.join(defaultStore, 'INPUT.json'), JSON.stringify(input));
    }

    const startedAt = Date.now();
    // Its own process group, so a timeout takes down whatever `npm start` spawned too
    const child = spawn('npm', ['start', '--silent'], {
        cwd: appDir,
        detached: true,
        env: {
            ...plainEnv(process.env),
            ...env,
            CRAWLEE_STORAGE_DIR: storageDir,
            APIFY_LOCAL_STORAGE_DIR: storageDir,
            APIFY_HEADLESS: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });

    let log = '';
    const collect = (chunk: Buffer) => {
        log += chunk.toString();
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);

    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        process.kill(-child.pid!, 'SIGKILL');
    }, timeoutSecs * 1000);

    // `once` rejects if the process can't be spawned at all
    const [exitCode] = (await once(child, 'close').finally(() => clearTimeout(timer))) as [number | null];

    let status = 'FAILED';
    if (timedOut) status = 'TIMED-OUT';
    else if (exitCode === 0) status = 'SUCCEEDED';
    return new LocalRunResult(status, exitCode, Date.now() - startedAt, log, storageDir);
};

/** The name Crawlee keeps a run's default storages under. */
const DEFAULT_STORAGE = 'default';
const PAGE_SIZE = 1000;

/**
 * A run on this machine, read from the SDK's local storage. It answers what `toFinishWith` and the other matchers
 * ask of a run, so the same assertions cover both runtimes. Nothing is charged locally, so there are no
 * `chargedEventCounts`.
 */
export class LocalRunResult implements RunOutcome {
    constructor(
        readonly status: string,
        readonly exitCode: number | null,
        private readonly durationMillis: number,
        private readonly log: string,
        /** Where the run's datasets, key-value stores and request queues are, for whatever isn't covered here. */
        readonly storageDir: string,
    ) {}

    private openStore = async () =>
        FileSystemKeyValueStoreClient.open(
            undefined,
            undefined,
            DEFAULT_STORAGE,
            this.storageDir,
            undefined,
            ADOPT_BARE_FILES,
        );

    getRunInfo = async () => ({ stats: { durationMillis: this.durationMillis } });

    /** Nothing about a local run changes after it finished. */
    fetchRunInfo = this.getRunInfo;

    getLog = async () => this.log;

    /** Every item of the default dataset. */
    getDataset = async <T>(): Promise<Dataset<T>> => {
        const dataset = await FileSystemDatasetClient.open(undefined, undefined, DEFAULT_STORAGE, this.storageDir);
        const items: unknown[] = [];
        for (;;) {
            const page = await dataset.getData(items.length, PAGE_SIZE);
            items.push(...page.items);
            if (page.items.length === 0 || items.length >= page.total) return { items: items as T[] };
        }
    };

    /** Like `RunTestResult.getStatistics`. A Crawlee 3 store names its records `<key>.json`, which the prefixes still match. */
    getStatistics = async (keys?: string | string[]): Promise<CrawlerStatistics | undefined> => {
        const wanted =
            keys === undefined
                ? (await this.listKeys())
                      .filter((key) => STATISTICS_KEY_PREFIXES.some((prefix) => key.startsWith(prefix)))
                      .sort()
                : [keys].flat();
        if (wanted.length === 0) return undefined;
        const records = await Promise.all(
            wanted.map(async (key) => ({ key, record: (await this.getRecord<CrawlerStatisticsRecord>(key))?.value })),
        );
        const missing = records.filter(({ record }) => !record).map(({ key }) => key);
        if (missing.length > 0) throw new MissingStatisticsError(missing);
        return sumStatistics(records as { key: string; record: CrawlerStatisticsRecord }[]);
    };

    /** Keys of the default key-value store. */
    listKeys = async (): Promise<string[]> => {
        const store = await this.openStore();
        const keys: string[] = [];
        for (let start: string | undefined; ; ) {
            const page = await store.listKeys(start, PAGE_SIZE);
            keys.push(...page.items.map(({ key }) => key));
            if (!page.isTruncated) return keys;
            start = page.nextExclusiveStartKey;
        }
    };

    /** A record of the default key-value store, decoded like `RunTestResult.getRecord`. */
    getRecord = async <T = unknown>(key: string): Promise<{ value: T; contentType: string } | undefined> => {
        const record = await (await this.openStore()).getValue(key);
        return record && { value: decode(record.value, record.contentType) as T, contentType: record.contentType };
    };
}

/** apify-client's `maybeParseBody`, which it doesn't export, minus the charset handling. */
const decode = (value: Buffer, contentType: string): unknown => {
    if (/^application\/json/i.test(contentType)) return JSON.parse(value.toString('utf8'));
    if (/^text\/|^application\/.*xml/i.test(contentType)) return value.toString('utf8');
    return value;
};

/** A directory for one Actor's local app and runs. */
export const createLocalRoot = async (): Promise<string> => mkdtemp(path.join(os.tmpdir(), 'apify-local-actor-'));
