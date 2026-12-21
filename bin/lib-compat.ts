import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * The oldest version of the apify-test-tools lib that `test` works with. The CLI ships separately from the lib, so a
 * repository can run the newest CLI with an old lib, and a mismatch in what they pass each other skips every test while
 * the run still passes. `test` refuses an older lib instead. Raising it is a breaking change of the workflows, see
 * CONTRIBUTING.md.
 */
export const OLDEST_SUPPORTED_LIB_VERSION = '1.0.0';

const parseVersion = (version: string) => version.split(/[.-]/, 3).map((part) => Number.parseInt(part, 10) || 0);

/** Whether `version` is older than `than`, comparing major, minor and patch. Pre-release tags are ignored. */
export const isOlderVersion = (version: string, than: string): boolean => {
    const [a, b] = [parseVersion(version), parseVersion(than)];
    for (let i = 0; i < 3; i++) {
        if (a[i] !== b[i]) return a[i] < b[i];
    }
    return false;
};

/** Finds a package the repository installed, the way Node would resolve it from `cwd`. */
export const findPackageDir = (cwd: string, name: string): string | undefined => {
    for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
        const packageDir = path.join(dir, 'node_modules', name);
        if (existsSync(path.join(packageDir, 'package.json'))) return packageDir;
        if (path.dirname(dir) === dir) return undefined;
    }
};

export const readPackageJson = async (packageDir: string) =>
    JSON.parse(await fs.readFile(path.join(packageDir, 'package.json'), 'utf8'));

/** The current and legacy package names, both of which repositories may still use. */
const LIB_PACKAGE_NAMES = ['@apify/test-tools', 'apify-test-tools'];

/**
 * Finds the installed lib under each package name, the way Node would resolve it from `cwd`.
 * Empty when it isn't installed, e.g. when the tests import it by path.
 */
export const findInstalledLibs = async (cwd: string): Promise<{ name: string; version: string }[]> => {
    const libs = [];
    for (const name of LIB_PACKAGE_NAMES) {
        const packageDir = findPackageDir(cwd, name);
        if (packageDir) libs.push({ name, version: (await readPackageJson(packageDir)).version });
    }
    return libs;
};

/**
 * What the lib can do, listed under `apify-test-tools.libFeatures` in its package.json, so the CLI doesn't depend on
 * release numbers. `waits-for-unfinished-builds`: the lib waits for builds `ACTOR_BUILDS` lists with `finished: false`.
 */
export const LIB_WAITS_FOR_BUILDS_FEATURE = 'waits-for-unfinished-builds';

/**
 * Whether every lib the repository installed has the feature. False when none is installed, e.g. when the tests
 * import it by path: that lib can be anything.
 */
export const installedLibsHaveFeature = async (cwd: string, feature: string): Promise<boolean> => {
    const packageDirs = LIB_PACKAGE_NAMES.map((name) => findPackageDir(cwd, name)).filter((dir) => dir !== undefined);
    if (packageDirs.length === 0) return false;
    for (const packageDir of packageDirs) {
        const features: unknown = (await readPackageJson(packageDir))['apify-test-tools']?.libFeatures;
        if (!Array.isArray(features) || !features.includes(feature)) return false;
    }
    return true;
};

/**
 * Throws when the repository installed a lib older than `OLDEST_SUPPORTED_LIB_VERSION`, under either name.
 * A lib that isn't installed, e.g. one the tests import by path, passes.
 */
export const assertSupportedLib = async (cwd: string): Promise<void> => {
    for (const { name, version } of await findInstalledLibs(cwd)) {
        if (version && isOlderVersion(version, OLDEST_SUPPORTED_LIB_VERSION)) {
            throw new Error(
                `The repository uses ${name} ${version}, older than ${OLDEST_SUPPORTED_LIB_VERSION}, the oldest ` +
                    'version this CLI supports. Update to @apify/test-tools in package.json.',
            );
        }
    }
};
