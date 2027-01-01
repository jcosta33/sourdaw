import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    readdirSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { type CleanupRecord } from '../cleanupLanes.ts';
import { AUTHOR_LOCK_REASON, githubAuthorizationGitEnv } from '../githubAppIdentity.ts';
import { laneIdentity, parseWorktrees } from '../removeLane.ts';

import { relativeImportClosure } from './fixtures/relativeImportClosure.ts';

const repositoryRoot = join(import.meta.dirname, '..', '..');
const cli = join(repositoryRoot, 'scripts', 'cleanupLanesCli.ts');

function fixture() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-cleanup-retry-')));
    const env = githubAuthorizationGitEnv();
    const git = (args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env }).trim();
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Fixture']);
    git(['config', 'user.email', 'fixture@example.com']);
    git(['remote', 'add', 'origin', 'https://github.com/jcosta33/sourdaw.git']);
    for (const path of relativeImportClosure(repositoryRoot, 'scripts/cleanupLanesCli.ts')) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), readFileSync(join(repositoryRoot, path)));
    }
    git(['add', 'scripts']);
    git(['commit', '-m', 'test: pin cleanup sources']);
    git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);

    const addLane = (name: string) => {
        const path = join(root, '.agents', 'worktrees', name);
        git(['worktree', 'add', '-b', `fix/${name}`, path]);
        git(['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, path]);
        return path;
    };
    const worktree = (path: string) => {
        const entries = parseWorktrees(
            execFileSync('git', ['-C', root, 'worktree', 'list', '--porcelain', '-z'], {
                encoding: 'utf8',
                env,
            })
        );
        const lane = entries.find((entry) => entry.path === path);
        if (lane === undefined) {
            throw new Error('fixture worktree missing');
        }
        return lane;
    };
    const identity = (path: string) => laneIdentity(worktree(path));
    const seed = (record: CleanupRecord) => {
        const directory = join(root, '.agents', 'lane-cleanup');
        mkdirSync(directory, { recursive: true });
        const key = createHash('sha256').update(JSON.stringify(record.identity)).digest('hex');
        const path = join(directory, `${key}.json`);
        writeFileSync(path, `${JSON.stringify(record)}\n`);
        return path;
    };
    const records = () =>
        readdirSync(join(root, '.agents', 'lane-cleanup')).filter((name) => /^[a-f0-9]{64}\.json$/.test(name));
    const run = (args: string[] = ['--retry-queued']) =>
        spawnSync(process.execPath, [cli, ...args], {
            cwd: root,
            encoding: 'utf8',
            env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC' },
            timeout: 30_000,
        });
    return {
        root,
        git,
        addLane,
        worktree,
        identity,
        seed,
        records,
        run,
        dispose: () => rmSync(root, { recursive: true, force: true }),
    };
}

function queuedRecord(root: string, identity: CleanupRecord['identity'], nextAttemptAt: number): CleanupRecord {
    return {
        version: 1,
        repository: 'jcosta33/sourdaw',
        primaryRoot: root,
        identity,
        status: 'pending',
        attempts: 3,
        nextAttemptAt,
        reason: 'awaiting retry',
    };
}

describe('lane:cleanup --retry-queued', () => {
    it('reconciles one protected replacement by exact record key', () => {
        const f = fixture();
        try {
            const queued = f.addLane('queued');
            const identity = f.identity(queued);
            const record = {
                ...queuedRecord(f.root, identity, 0),
                status: 'protected' as const,
                reason: 'queued worktree identity was replaced; old bookkeeping authority retired',
            };
            const recordPath = f.seed(record);
            const key = recordPath
                .split('/')
                .pop()
                ?.replace(/\.json$/, '');
            if (key === undefined) {
                throw new Error('record key missing');
            }
            f.git(['worktree', 'unlock', queued]);
            f.git(['worktree', 'remove', queued]);

            const result = f.run(['--reconcile', key]);

            expect(result.error).toBeUndefined();
            expect(result.status, result.stderr).toBe(0);
            expect(result.stdout).toContain('reconciled');
            expect(JSON.parse(readFileSync(recordPath, 'utf8'))).toMatchObject({ status: 'reconciled' });
            const status = f.run(['--status']);
            expect(status.error).toBeUndefined();
            expect(status.status, status.stderr).toBe(0);
            expect(status.stdout).toContain('terminal reconciliation retained');
        } finally {
            f.dispose();
        }
    }, 70_000);

    it.each(['live', 'reused'] as const)(
        'preserves the exact record bytes for a %s path',
        (state) => {
            const f = fixture();
            try {
                const queued = f.addLane('queued');
                const record = {
                    ...queuedRecord(f.root, f.identity(queued), 0),
                    status: 'protected' as const,
                    reason: 'queued worktree identity was replaced; old bookkeeping authority retired',
                };
                const recordPath = f.seed(record);
                if (state === 'reused') {
                    f.git(['worktree', 'unlock', queued]);
                    f.git(['worktree', 'remove', queued]);
                    f.git(['worktree', 'add', '-b', 'fix/reused', queued]);
                    f.git(['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, queued]);
                }
                const before = readFileSync(recordPath);
                const key = recordPath
                    .split('/')
                    .pop()
                    ?.replace(/\.json$/, '');
                if (key === undefined) {
                    throw new Error('record key missing');
                }

                const result = f.run(['--reconcile', key]);

                expect(result.error).toBeUndefined();
                expect(result.status, result.stderr).toBe(0);
                expect(result.stdout).toContain('protected');
                expect(result.stdout).toContain('custody preserved');
                expect(readFileSync(recordPath)).toEqual(before);
                expect(f.worktree(queued)).toMatchObject({ locked: true, lockReason: AUTHOR_LOCK_REASON });
            } finally {
                f.dispose();
            }
        },
        60_000
    );

    it('leaves a future retry unchanged without discovering an unqueued worktree', () => {
        const f = fixture();
        try {
            const queued = f.addLane('queued');
            const unqueued = f.addLane('unqueued');
            const record = queuedRecord(f.root, f.identity(queued), Date.now() + 86_400_000);
            const recordPath = f.seed(record);
            const before = f.records();

            const result = f.run();

            expect(result.error).toBeUndefined();
            expect(result.status, result.stderr).toBe(0);
            expect(JSON.parse(readFileSync(recordPath, 'utf8'))).toEqual(record);
            expect(f.records()).toEqual(before);
            expect(existsSync(queued)).toBe(true);
            expect(existsSync(unqueued)).toBe(true);
        } finally {
            f.dispose();
        }
    }, 60_000);

    it('honors shared inspection backoff for a due record without authentication', () => {
        const f = fixture();
        try {
            const queued = f.addLane('queued');
            const record = queuedRecord(f.root, f.identity(queued), 0);
            const recordPath = f.seed(record);
            const before = f.records();
            writeFileSync(
                join(f.root, '.agents', 'lane-cleanup', 'inspection-backoff.json'),
                JSON.stringify({ nextAttemptAt: Date.now() + 86_400_000 })
            );

            const result = f.run();

            expect(result.error).toBeUndefined();
            expect(result.status, result.stderr).toBe(0);
            expect(JSON.parse(readFileSync(recordPath, 'utf8'))).toEqual(record);
            expect(f.records()).toEqual(before);
            expect(existsSync(queued)).toBe(true);
        } finally {
            f.dispose();
        }
    }, 60_000);

    it('protects a replaced queued identity without discovering or removing worktrees', () => {
        const f = fixture();
        try {
            const replaced = f.addLane('replaced');
            const unqueued = f.addLane('unqueued');
            const record = queuedRecord(f.root, f.identity(replaced), 0);
            record.removal = { guardFailure: null };
            const recordPath = f.seed(record);
            const persistedBefore = JSON.parse(readFileSync(recordPath, 'utf8')) as CleanupRecord;
            const before = f.records();
            writeFileSync(join(replaced, 'replacement'), 'new head');
            f.git(['-C', replaced, 'add', 'replacement']);
            f.git(['-C', replaced, 'commit', '-m', 'test: replace queued head']);

            const result = f.run();

            expect(result.error).toBeUndefined();
            expect(result.status, result.stderr).toBe(0);
            expect(result.stdout).toContain('queued worktree identity was replaced');
            const updated = JSON.parse(readFileSync(recordPath, 'utf8')) as CleanupRecord;
            expect(updated).toMatchObject({
                identity: persistedBefore.identity,
                status: 'protected',
                reason: 'queued worktree identity was replaced; old bookkeeping authority retired',
            });
            expect(updated.identity).toEqual(record.identity);
            expect(updated.removal).toBeUndefined();
            expect(f.records()).toEqual(before);
            expect(existsSync(replaced)).toBe(true);
            expect(existsSync(unqueued)).toBe(true);
            expect(f.worktree(replaced)).toMatchObject({ locked: true, lockReason: AUTHOR_LOCK_REASON });
            expect(f.worktree(unqueued)).toMatchObject({ locked: true, lockReason: AUTHOR_LOCK_REASON });
        } finally {
            f.dispose();
        }
    }, 60_000);
});
