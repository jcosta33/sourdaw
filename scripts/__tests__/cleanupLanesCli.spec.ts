import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { githubAuthorizationGitEnv } from '../githubAppIdentity.ts';

import { relativeImportClosure } from './fixtures/relativeImportClosure.ts';

const repositoryRoot = join(import.meta.dirname, '..', '..');
const cli = join(repositoryRoot, 'scripts', 'cleanupLanesCli.ts');

/**
 * A temporary primary whose `origin/main` pins a byte copy of the CLI's relative-import closure.
 * Its `origin` names another repository and it holds no role credentials, so a run that passes
 * verification refuses at the cleanup's local origin-URL check before any authentication or network
 * call.
 */
function closureFixture() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-cleanup-closure-')));
    const env = githubAuthorizationGitEnv();
    const git = (args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env }).trim();
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Fixture']);
    git(['config', 'user.email', 'fixture@example.com']);
    git(['remote', 'add', 'origin', 'https://example.invalid/not-sourdaw.git']);
    const closure = relativeImportClosure(repositoryRoot, 'scripts/cleanupLanesCli.ts');
    for (const path of closure) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), readFileSync(join(repositoryRoot, path)));
    }
    git(['add', 'scripts']);
    git(['commit', '-m', 'test: pin cleanup sources']);
    git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    const run = (args: string[] = []) =>
        spawnSync(process.execPath, [cli, ...args], {
            cwd: root,
            encoding: 'utf8',
            timeout: 10_000,
            env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
        });
    return { closure, git, root, run, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

describe('lane:cleanup import-closure verification', () => {
    it('refuses to run when a transitive worker import differs from origin/main', () => {
        const f = closureFixture();
        try {
            expect(f.closure).toEqual(
                expect.arrayContaining([
                    'scripts/cleanupLanes.ts',
                    'scripts/removeLane.ts',
                    'scripts/trusted-github/import-scan.ts',
                    'scripts/trusted-github/source-lexer.ts',
                ])
            );
            const path = 'scripts/removeLane.ts';
            writeFileSync(join(f.root, path), 'export {};\n');
            f.git(['add', path]);
            f.git(['commit', '-m', 'test: change pinned removal']);
            f.git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);

            const result = f.run();

            expect(result.error).toBeUndefined();
            expect(result.status).toBe(1);
            expect(result.stderr).toContain(
                'scripts/removeLane.ts does not match origin/main; refusing to run a mutated copy'
            );
        } finally {
            f.dispose();
        }
    }, 60_000);

    it('passes verification when the whole closure matches origin/main', () => {
        const f = closureFixture();
        try {
            const result = f.run();

            expect(result.error).toBeUndefined();
            expect(result.status).toBe(1);
            expect(result.stderr).toContain('cleanup origin is not the required repository');
            expect(result.stderr).not.toContain('origin/main; refusing');
        } finally {
            f.dispose();
        }
    }, 60_000);
});

describe('lane:cleanup status', () => {
    it('reports an empty queue without creating state or modifying Git exclusions', () => {
        const f = closureFixture();
        try {
            const exclude = join(f.root, '.git', 'info', 'exclude');
            const before = readFileSync(exclude);
            const result = f.run(['--status']);

            expect(result.error).toBeUndefined();
            expect(result.status).toBe(0);
            expect(result.stdout.trim()).toBe('');
            expect(existsSync(join(f.root, '.agents', 'lane-cleanup'))).toBe(false);
            expect(readFileSync(exclude)).toEqual(before);
        } finally {
            f.dispose();
        }
    }, 30_000);
});

describe('lane:cleanup saved status', () => {
    it('reports live custody, backoff, missing paths and replacement without changing Git state', () => {
        const f = closureFixture();
        try {
            const managed = join(f.root, '.agents', 'worktrees');
            mkdirSync(managed, { recursive: true });
            const present = join(managed, 'present');
            const absent = join(managed, 'absent');
            const replaced = join(managed, 'replaced');
            f.git(['worktree', 'add', '-b', 'fix/present', present]);
            f.git(['worktree', 'add', '-b', 'fix/absent', absent]);
            f.git(['worktree', 'add', '-b', 'fix/replaced', replaced]);
            for (const path of [present, absent, replaced]) {
                f.git(['worktree', 'lock', '--reason', 'active:sourdaw-author', path]);
            }
            const head = f.git(['rev-parse', 'HEAD']);
            const identity = (path: string, branch: string) => {
                const stat = lstatSync(path);
                return {
                    path,
                    head,
                    branch,
                    detached: false,
                    directory: { dev: stat.dev, ino: stat.ino, birthtimeMs: stat.birthtimeMs },
                };
            };
            const presentIdentity = identity(present, 'fix/present');
            const absentIdentity = identity(absent, 'fix/absent');
            const replacedIdentity = { ...identity(replaced, 'fix/replaced'), head: '1'.repeat(40) };
            const directory = join(f.root, '.agents', 'lane-cleanup');
            mkdirSync(directory, { recursive: true });
            const rowDeadline = Date.parse('2099-01-01T00:00:00.000Z');
            const sharedDeadline = Date.parse('2099-01-02T00:00:00.000Z');
            for (const item of [presentIdentity, absentIdentity, replacedIdentity]) {
                const key = createHash('sha256').update(JSON.stringify(item)).digest('hex');
                writeFileSync(
                    join(directory, `${key}.json`),
                    JSON.stringify({
                        version: 1,
                        repository: 'jcosta33/sourdaw',
                        primaryRoot: f.root,
                        identity: item,
                        status: 'pending',
                        attempts: 1,
                        nextAttemptAt: rowDeadline,
                        reason: 'awaiting inspection \u009B',
                    })
                );
            }
            writeFileSync(
                join(directory, 'inspection-backoff.json'),
                JSON.stringify({ nextAttemptAt: sharedDeadline })
            );
            rmSync(absent, { recursive: true, force: true });
            const registrations = f.git(['worktree', 'list', '--porcelain']);
            const absentIndex = join(f.root, '.git', 'worktrees', 'absent', 'index');
            const index = readFileSync(absentIndex);
            const result = f.run(['--status']);

            expect(result.error).toBeUndefined();
            expect(result.status).toBe(0);
            const lines = result.stdout.split('\n');
            const presentLine = lines.find((line) => line.includes(present));
            const absentLine = lines.find((line) => line.includes(absent));
            const replacedLine = lines.find((line) => line.includes(replaced));
            expect(presentLine).toContain('pending');
            expect(presentLine).toContain('awaiting inspection');
            expect(presentLine).toContain('\\u009b');
            expect(presentLine).toContain('path present');
            expect(presentLine).toMatch(/\bregistered\b/);
            expect(presentLine).toContain('fix/present');
            expect(presentLine).toContain('Sourdaw author');
            expect(presentLine).toContain('earliest retry');
            expect(presentLine).toContain('2099-01-02');
            expect(absentLine).toContain('path absent');
            expect(absentLine).toMatch(/\bregistered\b/);
            expect(absentLine).toContain('preserve registration and index; ask the lane owner to reconcile custody');
            expect(absentLine).not.toMatch(/earliest retry|next native worker run/);
            expect(replacedLine).toMatch(/\bregistered\b/);
            expect(replacedLine).toContain('preserve');
            expect(f.git(['worktree', 'list', '--porcelain'])).toBe(registrations);
            expect(readFileSync(absentIndex)).toEqual(index);

            writeFileSync(join(directory, 'inspection-backoff.json'), JSON.stringify({ nextAttemptAt: 0 }));
            const presentKey = createHash('sha256').update(JSON.stringify(presentIdentity)).digest('hex');
            const presentRecordPath = join(directory, `${presentKey}.json`);
            const presentRecord = JSON.parse(readFileSync(presentRecordPath, 'utf8'));
            presentRecord.nextAttemptAt = 0;
            writeFileSync(presentRecordPath, JSON.stringify(presentRecord));
            writeFileSync(absent, 'replacement file');
            const due = f.run(['--status']);

            expect(due.error).toBeUndefined();
            expect(due.status).toBe(0);
            const dueLines = due.stdout.split('\n');
            expect(dueLines.find((line) => line.includes(present))).toContain('next native worker run');
            expect(dueLines.find((line) => line.includes(absent))).toContain('path present, not a canonical directory');
            expect(dueLines.find((line) => line.includes(absent))).toContain('preserve');
            expect(readFileSync(absentIndex)).toEqual(index);
        } finally {
            f.dispose();
        }
    }, 40_000);
});
