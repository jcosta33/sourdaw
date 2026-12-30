import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    cleanupDirectory,
    cleanupLanes,
    reconcileCleanupRecord,
    readCleanupRecords,
    retryQueuedLanes,
    withCleanupLock,
    type CleanupPort,
    type CleanupRecord,
} from '../cleanupLanes.ts';
import { AUTHOR_BOT_NODE_ID, AUTHOR_LOCK_REASON, githubAuthorizationGitEnv } from '../githubAppIdentity.ts';
import { guardFailureReceiptPath, type GuardFailureReceipt } from '../prContract.ts';
import { laneIdentity, shellPort, type PullRequest, type ShellRunner } from '../removeLane.ts';
import { writeGuardFailureReceipt } from '../resourceGuard.ts';

function fixture() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-terminal-cleanup-')));
    const env = githubAuthorizationGitEnv();
    const git = (args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env }).trim();
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Fixture']);
    git(['config', 'user.email', 'fixture@example.com']);
    writeFileSync(join(root, '.gitignore'), '.agents/\n.env\nnode_modules/\n');
    writeFileSync(join(root, 'tracked'), 'original');
    git(['add', '.']);
    git(['commit', '-m', 'fixture']);

    const lane = join(root, '.agents/worktrees/author');
    git(['worktree', 'add', '-b', 'fix/fixture', lane]);
    git(['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, lane]);
    const head = git(['rev-parse', 'HEAD']);
    const pr: PullRequest = {
        number: 42,
        headRefName: 'fix/fixture',
        headRefOid: head,
        headRepository: 'jcosta33/sourdaw',
        baseRefName: 'main',
        state: 'MERGED',
        isDraft: false,
        mergedAt: '2026-10-28T00:00:00Z',
    };
    const shell: ShellRunner = {
        capture: (command, args, options) => {
            const output = execFileSync(command, args, {
                cwd: root,
                env: options?.processClock === 'utc' ? { ...env, LC_ALL: 'C', TZ: 'UTC' } : env,
                encoding: 'utf8',
                maxBuffer: 64 * 1024 * 1024,
            });
            return options?.preserveStdout ? output : output.trim();
        },
        run: (command, args) => {
            execFileSync(command, args, { cwd: root, env });
        },
    };
    const native = shellPort(shell, root);
    const now = 1_000;
    const port: CleanupPort = {
        primaryRoot: root,
        now: () => now,
        serialize: (operation) => withCleanupLock(root, shell, operation),
        log: () => {},
        removal: {
            ...native,
            repository: () => 'jcosta33/sourdaw',
            fetch: () => {},
            pullRequests: () => [pr],
            commitPullRequests: () => [pr],
            stateEvents: () => [
                {
                    event: 'closed',
                    createdAt: '2026-08-15T00:00:00Z',
                    actorNodeId: AUTHOR_BOT_NODE_ID,
                    actorLogin: 'fixture',
                    actorType: 'Bot',
                },
            ],
            currentDirectory: () => root,
            active: () => false,
            remoteHead: () => undefined,
        },
    };
    return {
        root,
        lane,
        head,
        shell,
        port,
        git,
        dispose: () => rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }),
    };
}

function guardReceipt(head: string): GuardFailureReceipt {
    return {
        version: 1,
        lane: 'author',
        branch: 'fix/fixture',
        headSha: head,
        failedAt: '2026-10-28T00:00:00Z',
        reason: 'memory',
        command: 'pnpm',
        args: ['test:run', 'fixture.spec.ts'],
        profile: 'focused',
        peakRssBytes: 10,
        maxRssBytes: 5,
        durationMs: 100,
    };
}

function seedProtectedReplacement(
    f: ReturnType<typeof fixture>,
    options: { reason?: string; removal?: CleanupRecord['removal'] } = {}
) {
    const lane = f.port.removal.worktrees().find((entry) => entry.path === f.lane);
    if (lane === undefined) {
        throw new Error('fixture lane missing');
    }
    const identity = laneIdentity(lane, undefined, f.port.removal.administrationDirectory);
    const record: CleanupRecord = {
        version: 1,
        repository: 'jcosta33/sourdaw',
        primaryRoot: f.root,
        identity,
        status: 'protected',
        attempts: 0,
        nextAttemptAt: 0,
        reason: options.reason ?? 'queued worktree identity was replaced; old bookkeeping authority retired',
        removal: options.removal,
    };
    const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    const directory = cleanupDirectory(f.root);
    const path = join(directory, `${key}.json`);
    writeFileSync(path, `${JSON.stringify(record)}\n`);
    return { key, path };
}

describe('terminal protected cleanup reconciliation', { timeout: 30_000 }, () => {
    it('reconciles absent custody without clearing guard bytes or the branch', () => {
        const f = fixture();
        try {
            const seeded = seedProtectedReplacement(f);
            writeGuardFailureReceipt(f.root, guardReceipt(f.head));
            const receiptPath = guardFailureReceiptPath(f.root, 'author');
            const receiptBytes = readFileSync(receiptPath);
            f.git(['worktree', 'unlock', f.lane]);
            f.git(['worktree', 'remove', f.lane]);

            const outcome = reconcileCleanupRecord(f.port, seeded.key);

            expect(outcome).toMatchObject({ status: 'reconciled', lane: f.lane });
            expect(outcome.reason).toContain('terminal reconciliation confirmed');
            const savedRecord = readCleanupRecords(f.root)[0];
            if (savedRecord === undefined) {
                throw new Error('saved cleanup record missing');
            }
            expect(savedRecord).toMatchObject({ status: 'reconciled' });
            expect(savedRecord.reason).toContain('preserved guard, branch, index, archive, and lock custody');
            expect(readFileSync(receiptPath)).toEqual(receiptBytes);
            expect(f.git(['branch', '--list', 'fix/fixture'])).toContain('fix/fixture');
            expect(cleanupLanes(f.port)).toEqual([]);
            expect(retryQueuedLanes(f.port)).toEqual([]);
        } finally {
            f.dispose();
        }
    });

    it('preserves a protected record when its path is live or reused', () => {
        const f = fixture();
        try {
            const seeded = seedProtectedReplacement(f);
            const before = readFileSync(seeded.path);
            expect(reconcileCleanupRecord(f.port, seeded.key)).toMatchObject({ status: 'protected' });
            expect(readFileSync(seeded.path)).toEqual(before);

            f.git(['worktree', 'unlock', f.lane]);
            f.git(['worktree', 'remove', f.lane]);
            f.git(['worktree', 'add', '-b', 'fix/reused', f.lane]);
            expect(reconcileCleanupRecord(f.port, seeded.key)).toMatchObject({ status: 'protected' });
            expect(readFileSync(seeded.path)).toEqual(before);
            expect(f.port.removal.worktrees().some((lane) => lane.path === f.lane)).toBe(true);
        } finally {
            f.dispose();
        }
    });

    it('rejects unsupported replacement reasons and retained checkpoints', () => {
        const f = fixture();
        try {
            const seeded = seedProtectedReplacement(f, {
                reason: 'queued worktree identity was replaced; inspection failed (private details withheld)',
            });
            const before = readFileSync(seeded.path);
            expect(reconcileCleanupRecord(f.port, seeded.key)).toMatchObject({
                status: 'protected',
                reason: 'record is not an eligible replaced identity',
            });
            expect(readFileSync(seeded.path)).toEqual(before);
        } finally {
            f.dispose();
        }

        const checkpoint = fixture();
        try {
            const seeded = seedProtectedReplacement(checkpoint, { removal: { guardFailure: null } });
            checkpoint.git(['worktree', 'unlock', checkpoint.lane]);
            checkpoint.git(['worktree', 'remove', checkpoint.lane]);
            const before = readFileSync(seeded.path);

            expect(reconcileCleanupRecord(checkpoint.port, seeded.key)).toMatchObject({
                status: 'protected',
                reason: 'record retains a removal checkpoint; custody preserved',
            });
            expect(readFileSync(seeded.path)).toEqual(before);
        } finally {
            checkpoint.dispose();
        }
    });

    it('accepts the supported absent-administration reason', () => {
        const f = fixture();
        try {
            const reason =
                'queued worktree identity was replaced; old bookkeeping authority retired: ' +
                `cannot locate the administration directory of the absent worktree ${f.lane}`;
            const seeded = seedProtectedReplacement(f, { reason });
            f.git(['worktree', 'unlock', f.lane]);
            f.git(['worktree', 'remove', f.lane]);

            expect(reconcileCleanupRecord(f.port, seeded.key)).toMatchObject({ status: 'reconciled' });
        } finally {
            f.dispose();
        }
    });

    it('keeps exact-record reconciliation behind the existing cleanup lock', () => {
        const f = fixture();
        try {
            const seeded = seedProtectedReplacement(f);
            const reconcile = () => reconcileCleanupRecord(f.port, seeded.key);
            expect(() => withCleanupLock(f.root, f.shell, reconcile)).toThrow('cleanup worker is already running');
            expect(readCleanupRecords(f.root)[0]).toMatchObject({ status: 'protected' });
        } finally {
            f.dispose();
        }
    });
});
