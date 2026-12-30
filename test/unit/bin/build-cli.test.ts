import { spawnSync } from 'node:child_process';
import process from 'node:process';

import { describe, expect, inject, it } from 'vitest';

const cliPath = inject('cliPath');

// yargs words its messages in the system's language, and the assertions below quote the English ones
const run = (command: string[], input: string, env: NodeJS.ProcessEnv = process.env) =>
    spawnSync(cliPath, command, {
        encoding: 'utf8',
        input,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...env, LC_ALL: 'C' },
    });
const runBuild = (input: string, args: string[] = ['--version-number', '0.99']) => run(['build', ...args], input);

describe('build and notify CLI', () => {
    it('builds nothing for an empty list and prints an empty build list', () => {
        const result = runBuild('{"actors":[]}');
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toStrictEqual([]);
    });

    it('fails on empty stdin instead of building nothing', () => {
        const result = runBuild('');
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('Expected the Actors to build as JSON on stdin, got nothing');
        expect(result.stdout).toBe('');
    });

    it('rejects a malformed --version-number', () => {
        const result = runBuild('{"actors":[]}', ['--version-number', 'latest']);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('--version-number must look like 0.1 or be "default"');
    });

    it('requires --version-number', () => {
        const result = runBuild('{"actors":[]}', []);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('Missing required argument: version-number');
    });

    it('setup-test-version rejects a version that is not a version number', () => {
        const result = run(['setup-test-version', '--version-number', 'default'], '');
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('--version-number must look like 0.99, got "default"');
    });

    it('takes --wait-until docker-build', () => {
        const result = runBuild('{"actors":[]}', ['--version-number', '0.99', '--wait-until', 'docker-build']);
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toStrictEqual([]);
    });

    // Empty is what the PR workflow would pass if nothing had been published
    it.each(['', 'abc1234'])('rejects %j as --source-commit', (sourceCommit) => {
        const result = runBuild('{"actors":[]}', [
            '--version-number',
            '0.99',
            '--source-branch',
            'some-branch',
            '--source-commit',
            sourceCommit,
        ]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('--source-commit must be a full commit SHA');
    });

    it('takes --source-commit only with --source-branch', () => {
        const args = ['--version-number', '0.99', '--source-commit', 'a'.repeat(40)];
        const alone = runBuild('{"actors":[]}', args);
        expect(alone.status).toBe(1);
        expect(alone.stderr).toContain('source-commit -> source-branch');

        const withBranch = runBuild('{"actors":[]}', [...args, '--source-branch', 'some-branch']);
        expect(withBranch.status, withBranch.stderr).toBe(0);
    });

    it('rejects an unknown --wait-until', () => {
        const result = runBuild('{"actors":[]}', ['--version-number', '0.99', '--wait-until', 'started']);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('Invalid values');
    });

    it('notify takes one channel per call', () => {
        const result = run(['notify', '--slack-channel', '#a', '--slack-channel', '#b'], '{}');
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('--slack-channel takes one channel, call notify once for each channel');
    });
});
