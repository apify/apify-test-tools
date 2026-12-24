/* eslint-disable no-console */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG_JSON_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');

const pkgJson = JSON.parse(readFileSync(PKG_JSON_PATH, 'utf8'));

const PACKAGE_NAME = pkgJson.name;
const VERSION = pkgJson.version;

const nextVersion = addBetaSuffixToVersion(VERSION);
console.log(`before-deploy: Setting version to ${nextVersion}`);
pkgJson.version = nextVersion;

writeFileSync(PKG_JSON_PATH, `${JSON.stringify(pkgJson, null, 2)}\n`);

function addBetaSuffixToVersion(version) {
    const result = spawnSync('npm', ['show', PACKAGE_NAME, 'versions', '--json'], { encoding: 'utf8' });
    if (result.error) throw result.error;
    let response;
    try {
        response = JSON.parse(result.stdout);
    } catch (error) {
        if (result.stderr) throw new Error(result.stderr);
        throw error;
    }
    // A package that was never published has no versions. Other registry errors must still fail the release.
    if (result.status !== 0 && response.error?.code !== 'E404') {
        throw new Error(result.stderr || JSON.stringify(response));
    }
    // Normalize npm's output: npm 12 wraps the versions in an extra array ([[...]]),
    // and npm returns a bare string for packages with a single published version.
    const versions = result.status === 0 ? [response].flat(Infinity).filter((v) => typeof v === 'string') : [];

    if (versions.some((v) => v === version)) {
        console.error(
            `before-deploy: A release with version ${version} already exists. Please increment version accordingly.`,
        );
        process.exit(1);
    }

    const prereleaseNumbers = versions
        .filter((v) => v.startsWith(version) && v.includes('-'))
        .map((v) => Number(v.match(/\.(\d+)$/)[1]));
    const lastPrereleaseNumber = Math.max(-1, ...prereleaseNumbers);
    return `${version}-beta.${lastPrereleaseNumber + 1}`;
}
