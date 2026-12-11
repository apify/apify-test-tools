import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { assertSupportedLib, findInstalledLibs, isOlderVersion } from '../../../bin/lib-compat.js';

describe('isOlderVersion', () => {
    it.each([
        ['0.2.3', '0.2.4', true],
        ['0.2.4', '0.2.4', false],
        ['0.10.0', '0.9.0', false],
        ['0.9.12', '0.10.0', true],
        ['1.0.0-beta.1', '1.0.0', false],
        ['0.11.0', '1.0.0', true],
    ])('%s is older than %s: %s', (version, than, older) => {
        expect(isOlderVersion(version, than)).toBe(older);
    });
});

describe.each(['@apify/test-tools', 'apify-test-tools'])('findInstalledLibs with %s', (packageName) => {
    let dir: string;

    beforeAll(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'apify-lib-compat-'));
        await mkdir(path.join(dir, 'node_modules', packageName), { recursive: true });
        await writeFile(path.join(dir, 'node_modules', packageName, 'package.json'), '{"version": "0.8.2"}');
        await mkdir(path.join(dir, 'packages/actor'), { recursive: true });
    });

    afterAll(async () => {
        if (dir) await rm(dir, { recursive: true, force: true });
    });

    it('finds the version Node would resolve, also from a subfolder', async () => {
        expect(await findInstalledLibs(dir)).toEqual([{ name: packageName, version: '0.8.2' }]);
        expect(await findInstalledLibs(path.join(dir, 'packages/actor'))).toEqual([
            { name: packageName, version: '0.8.2' },
        ]);
    });

    it('finds none where the lib is not installed', async () => {
        expect(await findInstalledLibs(os.tmpdir())).toEqual([]);
    });

    it('refuses an unsupported installed lib', async () => {
        await expect(assertSupportedLib(dir)).rejects.toThrow(`uses ${packageName} 0.8.2`);
    });
});

describe('assertSupportedLib', () => {
    it('refuses a nearer legacy lib even when a supported scoped lib is installed at the root', async () => {
        const dir = await mkdtemp(path.join(os.tmpdir(), 'apify-lib-compat-'));
        try {
            await mkdir(path.join(dir, 'node_modules/@apify/test-tools'), { recursive: true });
            await writeFile(path.join(dir, 'node_modules/@apify/test-tools/package.json'), '{"version": "1.0.1"}');
            const actorDir = path.join(dir, 'packages/actor');
            await mkdir(path.join(actorDir, 'node_modules/apify-test-tools'), { recursive: true });
            await writeFile(path.join(actorDir, 'node_modules/apify-test-tools/package.json'), '{"version": "0.11.0"}');

            expect(await findInstalledLibs(actorDir)).toEqual([
                { name: '@apify/test-tools', version: '1.0.1' },
                { name: 'apify-test-tools', version: '0.11.0' },
            ]);
            await expect(assertSupportedLib(actorDir)).rejects.toThrow('uses apify-test-tools 0.11.0');
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('passes where the lib is not installed, e.g. when the tests import it by path', async () => {
        await expect(assertSupportedLib(os.tmpdir())).resolves.toBeUndefined();
    });
});
