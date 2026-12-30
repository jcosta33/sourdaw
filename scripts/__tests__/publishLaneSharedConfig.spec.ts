import { execFileSync } from 'node:child_process';
import {
    chmodSync,
    existsSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
    AUTHOR_BOT_COMMIT_EMAIL,
    AUTHOR_BOT_COMMIT_NAME,
    githubAuthorizationGitEnv,
    type GhSession,
} from '../githubAppIdentity.ts';
import { localAdoptionPort, shellPort } from '../publishLane.ts';
import { runSharedConfigWrite } from '../sharedGitConfig.ts';

describe('shared config contention in publisher ports', { timeout: 20_000 }, () => {
    function fixture() {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-publish-config-'));
        execFileSync('git', ['init', root], { stdio: 'ignore' });
        const lock = join(root, '.git', 'config.lock');
        const log = join(root, 'attempts');
        const shim = join(root, 'git-shim');
        const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
        writeFileSync(
            shim,
            `#!/usr/bin/env node\n` +
                `const { spawnSync } = require('node:child_process');\n` +
                `const { appendFileSync, existsSync, unlinkSync } = require('node:fs');\n` +
                `const args = process.argv.slice(2);\n` +
                `const result = spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });\n` +
                `if (args.includes('config') && !args.includes('--list') && !args.includes('--get')) { appendFileSync(${JSON.stringify(log)}, JSON.stringify([process.env.LC_ALL, process.env.TEST_SENTINEL]) + '\\n'); }\n` +
                `if (result.status !== 0 && existsSync(${JSON.stringify(lock)})) unlinkSync(${JSON.stringify(lock)});\n` +
                `process.exit(result.status ?? 1);\n`
        );
        chmodSync(shim, 0o700);
        const env = githubAuthorizationGitEnv({ PATH: process.env.PATH, TEST_SENTINEL: 'preserved', LC_ALL: 'other' });
        const session: GhSession = { configDir: root, env, dispose: () => {} };
        const port = shellPort(session, root, root, { git: shim, gh: 'gh' });
        const adoption = localAdoptionPort(
            { primaryRoot: root, commonDir: join(root, '.git'), gitPath: shim, ghPath: 'gh', originCommit: '' },
            env
        );
        const git = (args: string[]) => execFileSync(realGit, args, { cwd: root, encoding: 'utf8' }).trim();
        return { root, lock, log, port, adoption, git };
    }

    it.each(['publish', 'adoption'])('waits for a competing writer before recording the %s author model', (route) => {
        const f = fixture();
        try {
            writeFileSync(f.lock, 'competing writer');
            if (route === 'publish') {
                f.port.saveAuthorModel('fix/12/example', 'gpt-6.1-terra');
            } else {
                f.adoption.saveModel('fix/12/example', 'gpt-6.1-terra');
            }
            expect(f.git(['config', '--local', '--get', 'branch.fix/12/example.sourdaw-author-model'])).toBe(
                'gpt-6.1-terra'
            );
            expect(
                readFileSync(f.log, 'utf8')
                    .trim()
                    .split('\n')
                    .map((line) => JSON.parse(line))
            ).toEqual([
                ['C', 'preserved'],
                ['C', 'preserved'],
            ]);
        } finally {
            rmSync(f.root, { recursive: true, force: true });
        }
    });

    it('enables the local extension under contention even when an include says true', () => {
        const f = fixture();
        try {
            const include = join(f.root, 'included-config');
            writeFileSync(include, '[extensions]\nworktreeConfig = true\n');
            f.git(['config', '--local', 'include.path', include]);
            const identityKeys: Array<[string, string]> = [
                ['user.name', AUTHOR_BOT_COMMIT_NAME],
                ['user.email', AUTHOR_BOT_COMMIT_EMAIL],
                ['commit.gpgsign', 'false'],
            ];
            for (const [key, value] of identityKeys) {
                f.git(['config', '--worktree', key, value]);
                expect(f.git(['config', '--worktree', '--get', key])).toBe(value);
            }
            expect(f.adoption.identity(f.root)).toBe(false);
            writeFileSync(f.lock, 'competing writer');
            f.adoption.stamp(f.root);
            expect(f.adoption.identity(f.root)).toBe(true);
            expect(f.git(['config', '--local', '--get', 'extensions.worktreeConfig'])).toBe('true');
            expect(f.git(['config', '--worktree', '--get', 'user.email'])).toBe(AUTHOR_BOT_COMMIT_EMAIL);
            expect(
                readFileSync(f.log, 'utf8')
                    .trim()
                    .split('\n')
                    .slice(0, 2)
                    .map((line) => JSON.parse(line))
            ).toEqual([
                ['C', 'preserved'],
                ['C', 'preserved'],
            ]);
        } finally {
            rmSync(f.root, { recursive: true, force: true });
        }
    });

    it('stamps a lane without taking the shared lock when its extension is enabled', () => {
        const f = fixture();
        try {
            f.git(['config', '--local', 'extensions.worktreeConfig', 'true']);
            writeFileSync(f.lock, 'competing writer');
            f.adoption.stamp(f.root);
            expect(existsSync(f.lock)).toBe(true);
            expect(f.git(['config', '--worktree', '--get', 'user.email'])).toBe(AUTHOR_BOT_COMMIT_EMAIL);
        } finally {
            rmSync(f.root, { recursive: true, force: true });
        }
    });

    it('does not retry a config lock permission failure', () => {
        const error = new Error('error: could not lock config file /repo/File exists/config: Permission denied');
        const write = vi.fn(() => {
            throw error;
        });
        const wait = vi.fn();
        expect(() => runSharedConfigWrite(write, wait)).toThrow(error);
        expect(write).toHaveBeenCalledTimes(1);
        expect(wait).not.toHaveBeenCalled();
    });

    it('waits the default backoff between contended attempts', () => {
        const write = vi
            .fn<() => void>()
            .mockImplementationOnce(() => {
                throw new Error('git failed with exit 255: error: could not lock config file .git/config: File exists');
            })
            .mockImplementationOnce(() => {
                throw new Error('git failed with exit 255: error: could not lock config file .git/config: File exists');
            })
            .mockImplementationOnce(() => undefined);
        const sleep = vi.spyOn(Atomics, 'wait');
        try {
            runSharedConfigWrite(write);
            expect(write).toHaveBeenCalledTimes(3);
            expect(sleep.mock.calls.map((call) => call[3])).toEqual([50, 100]);
        } finally {
            sleep.mockRestore();
        }
    });

    it('propagates a non-lock Git failure without retrying', () => {
        const f = fixture();
        try {
            expect(() => f.port.saveAuthorModel('invalid\nbranch', 'model')).toThrow(/invalid key/);
            expect(readFileSync(f.log, 'utf8').trim().split('\n')).toHaveLength(1);
        } finally {
            rmSync(f.root, { recursive: true, force: true });
        }
    });
});
