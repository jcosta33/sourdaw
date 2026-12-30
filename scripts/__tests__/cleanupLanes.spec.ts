import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
    closeSync,
    existsSync,
    fstatSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { ownedGuardReceipt, readCleanupFile } from '../cleanupLaneBookkeeping.ts';
import {
    authenticateCleanup,
    cleanupBackoff,
    cleanupDirectory,
    cleanupLanes,
    reconcileCleanupRecord,
    readCleanupRecords,
    retryQueuedLanes,
    withCleanupLock,
    type CleanupPort,
    type CleanupRecord,
} from '../cleanupLanes.ts';
import {
    AUTHOR_BOT_NODE_ID,
    AUTHOR_LOCK_REASON,
    githubAuthorizationGitEnv,
    type authenticateRole,
} from '../githubAppIdentity.ts';
import { CENSUS_ATTEMPTS, laneIsActive } from '../laneActivity.ts';
import { guardFailureReceiptPath, type GuardFailureReceipt } from '../prContract.ts';
import {
    capture as nativeCapture,
    LaneSafetyRefusal,
    laneIdentity,
    removeLane,
    shellPort,
    type PullRequest,
    type ShellRunner,
} from '../removeLane.ts';
import { writeGuardFailureReceipt } from '../resourceGuard.ts';
import * as resourceGuard from '../resourceGuard.ts';

function fixture() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-cleanup-')));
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
    let now = 1_000;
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
        pr,
        git,
        shell,
        port,
        advance: () => {
            now += 100_000_000;
        },
        dispose: () => rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }),
    };
}

function guardReceipt(head: string, failedAt = '2026-10-28T00:00:00Z'): GuardFailureReceipt {
    return {
        version: 1,
        lane: 'author',
        branch: 'fix/fixture',
        headSha: head,
        failedAt,
        reason: 'memory',
        command: 'pnpm',
        args: ['test:run', 'fixture.spec.ts'],
        profile: 'focused',
        peakRssBytes: 10,
        maxRssBytes: 5,
        durationMs: 100,
    };
}

const cleanupLockRef = 'refs/sourdaw/lane-cleanup/lock';

function installLock(root: string, owner: unknown): string {
    const oid = execFileSync('git', ['-C', root, 'hash-object', '-w', '--stdin'], {
        input: JSON.stringify(owner),
        encoding: 'utf8',
        env: githubAuthorizationGitEnv(),
    }).trim();
    execFileSync('git', ['-C', root, 'update-ref', cleanupLockRef, oid], { env: githubAuthorizationGitEnv() });
    return oid;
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
    return { key, path, record };
}

// Real-Git cleanup fixtures can exceed the 5 s default under host load (one measured 7.4 s).
// The real-Git suites use a 30 s ceiling; the synthetic proof suites below keep the default.
describe('automatic lane cleanup', { timeout: 30_000 }, () => {
    it('reconciles one protected replacement only after fresh absence and registration proof', () => {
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
            expect(readCleanupRecords(f.root)[0]).toMatchObject({ status: 'reconciled' });
            const savedRecord = readFileSync(seeded.path, 'utf8');
            expect(savedRecord).toContain('preserved guard, branch, index, archive, and lock custody');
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

    it('rejects a protected record with an arbitrary replacement reason', () => {
        const f = fixture();
        try {
            const seeded = seedProtectedReplacement(f, {
                reason: 'queued worktree identity was replaced; inspection failed (private details withheld)',
            });
            const before = readFileSync(seeded.path);

            const outcome = reconcileCleanupRecord(f.port, seeded.key);

            expect(outcome).toMatchObject({
                status: 'protected',
                reason: 'record is not an eligible replaced identity',
            });
            expect(readFileSync(seeded.path)).toEqual(before);
        } finally {
            f.dispose();
        }
    });

    it('accepts the supported absent-administration replacement reason', () => {
        const f = fixture();
        try {
            const reason =
                'queued worktree identity was replaced; old bookkeeping authority retired: ' +
                `cannot locate the administration directory of the absent worktree ${f.lane}`;
            const seeded = seedProtectedReplacement(f, {
                reason,
            });
            f.git(['worktree', 'unlock', f.lane]);
            f.git(['worktree', 'remove', f.lane]);

            expect(reconcileCleanupRecord(f.port, seeded.key)).toMatchObject({ status: 'reconciled' });
        } finally {
            f.dispose();
        }
    });

    it('rejects terminal reconciliation while a removal checkpoint remains', () => {
        const f = fixture();
        try {
            const seeded = seedProtectedReplacement(f, { removal: { guardFailure: null } });
            f.git(['worktree', 'unlock', f.lane]);
            f.git(['worktree', 'remove', f.lane]);
            const before = readFileSync(seeded.path);

            const outcome = reconcileCleanupRecord(f.port, seeded.key);

            expect(outcome).toMatchObject({
                status: 'protected',
                reason: 'record retains a removal checkpoint; custody preserved',
            });
            expect(readFileSync(seeded.path)).toEqual(before);
        } finally {
            f.dispose();
        }
    });

    it('keeps exact-record reconciliation behind the existing cleanup lock', () => {
        const f = fixture();
        try {
            const seeded = seedProtectedReplacement(f);
            const reconcile = () => reconcileCleanupRecord(f.port, seeded.key);
            expect(() =>
                withCleanupLock(f.root, f.shell, reconcile)
            ).toThrow('cleanup worker is already running');
            expect(readCleanupRecords(f.root)[0]).toMatchObject({ status: 'protected' });
        } finally {
            f.dispose();
        }
    });

    it('preserves raw bytes and original receipt fingerprints, and distinguishes absent files', () => {
        const f = fixture();
        try {
            const missing = join(f.root, 'missing-file');
            expect(readCleanupFile(missing)).toBeUndefined();
            expect(readCleanupRecords(f.root)).toEqual([]);
            expect(
                ownedGuardReceipt(f.root, {
                    path: f.lane,
                    head: f.head,
                    branch: 'fix/fixture',
                    detached: false,
                    directory: { dev: 0, ino: 0, birthtimeMs: 0 },
                })
            ).toBeNull();
            const bytes = Buffer.from([0xff, 0, 0x41]);
            writeFileSync(missing, bytes);
            expect(readCleanupFile(missing)?.bytes).toEqual(bytes);
            writeGuardFailureReceipt(f.root, guardReceipt(f.head));
            const descriptor = openSync(guardFailureReceiptPath(f.root, 'author'), 'r');
            try {
                const stat = fstatSync(descriptor);
                expect(
                    ownedGuardReceipt(f.root, {
                        path: f.lane,
                        head: f.head,
                        branch: 'fix/fixture',
                        detached: false,
                        directory: { dev: 0, ino: 0, birthtimeMs: 0 },
                    })
                ).toEqual({
                    hash: createHash('sha256').update(readFileSync(descriptor)).digest('hex'),
                    dev: stat.dev,
                    ino: stat.ino,
                    birthtimeMs: stat.birthtimeMs,
                });
            } finally {
                closeSync(descriptor);
            }
        } finally {
            f.dispose();
        }
    });

    it.each(['directory', 'fifo', 'symlink', 'dangling symlink', 'symlink parent', 'dangling parent', 'read failure'])(
        'refuses %s promptly and closes every opened descriptor',
        (kind) => {
            const f = fixture();
            try {
                let path = join(f.root, 'read-target');
                if (kind === 'directory') {
                    mkdirSync(path);
                } else if (kind === 'fifo') {
                    execFileSync('mkfifo', [path], { env: githubAuthorizationGitEnv() });
                } else if (kind.endsWith('symlink')) {
                    const target = join(f.root, 'target');
                    if (kind === 'symlink') {
                        writeFileSync(target, 'unrelated bytes');
                    }
                    symlinkSync(target, path);
                } else if (kind.endsWith('parent')) {
                    const target = join(f.root, 'real-parent');
                    if (kind === 'symlink parent') {
                        mkdirSync(target);
                    }
                    symlinkSync(target, path, 'dir');
                    path = join(path, 'receipt');
                    if (kind === 'symlink parent') {
                        writeFileSync(path, 'unrelated parent bytes');
                    }
                } else {
                    writeFileSync(path, 'keep bytes');
                }
                const program = `
                    import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
                    const path=${JSON.stringify(path)},kind=${JSON.stringify(kind)};
                    const open=fs.openSync,close=fs.closeSync,read=fs.readFileSync;
                    const opened=[],closed=new Set();
                    fs.openSync=(file,...args)=>{const fd=open(file,...args);if(file===path)opened.push(fd);return fd;};
                    fs.closeSync=(fd)=>{closed.add(fd);return close(fd);};
                    fs.readFileSync=(file,...args)=>{if(kind==='read failure'&&opened.includes(file))throw Object.assign(new Error('read denied'),{code:'EACCES'});return read(file,...args);};
                    syncBuiltinESMExports();
                    const {readCleanupFile}=await import(${JSON.stringify(resolve('scripts/cleanupLaneBookkeeping.ts'))});
                    let error,code;try{readCleanupFile(path);}catch(caught){error=caught.message;code=caught.code;}
                    console.log(JSON.stringify({error,code,opened:opened.length,closed:opened.every(fd=>closed.has(fd))}));
                `;
                const result = JSON.parse(
                    execFileSync(process.execPath, ['--input-type=module', '-e', program], {
                        cwd: f.root,
                        encoding: 'utf8',
                        env: githubAuthorizationGitEnv(),
                        timeout: 5_000,
                    })
                );
                expect(result.error).toBeDefined();
                expect(result.closed).toBe(true);
                if (!kind.endsWith('symlink') && !kind.endsWith('parent')) {
                    expect(result.opened).toBeGreaterThan(0);
                }
                if (kind === 'read failure') {
                    expect(result.code).toBe('EACCES');
                }
            } finally {
                f.dispose();
            }
        }
    );

    it.each(['guard receipt', 'cleanup journal'])(
        'never reads a foreign payload swapped into a checked %s',
        (route) => {
            const f = fixture();
            const foreign = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-read-swap-')));
            try {
                cleanupLanes(f.port, undefined, true);
                const record = readCleanupRecords(f.root)[0]!;
                writeGuardFailureReceipt(f.root, guardReceipt(f.head));
                const directory = join(f.root, '.agents/lane-cleanup');
                const name = readdirSync(directory).find((entry) => /^[a-f0-9]{64}\.json$/.test(entry))!;
                const victim =
                    route === 'guard receipt' ? guardFailureReceiptPath(f.root, 'author') : join(directory, name);
                const target = join(foreign, 'payload');
                let payload: Record<string, unknown>;
                if (route === 'guard receipt') {
                    payload = { ...guardReceipt(f.head), command: 'foreign payload' };
                } else {
                    payload = { ...record, reason: 'foreign payload' };
                }
                writeFileSync(target, JSON.stringify(payload));
                const program = `
                    import fs from 'node:fs';
                    import {syncBuiltinESMExports} from 'node:module';
                    const path=${JSON.stringify(victim)},target=${JSON.stringify(target)};
                    const read=fs.readFileSync,open=fs.openSync,close=fs.closeSync;
                    const opened=[],closed=new Set();let swapped=false,foreignRead=false,owned;
                    fs.openSync=(file,...args)=>{const fd=open(file,...args);if(file===path){owned=fd;opened.push(fd);}return fd;};
                    fs.closeSync=(fd)=>{closed.add(fd);return close(fd);};
                    fs.readFileSync=(file,...args)=>{
                        if((file===path||file===owned)&&!swapped){fs.renameSync(path,path+'.original');fs.symlinkSync(target,path);swapped=true;}
                        if(file===path&&swapped)foreignRead=true;
                        return read(file,...args);
                    };
                    syncBuiltinESMExports();
                    let error;
                    try{
                        if(${JSON.stringify(route)}==='guard receipt'){
                            const {ownedGuardReceipt}=await import(${JSON.stringify(resolve('scripts/cleanupLaneBookkeeping.ts'))});
                            ownedGuardReceipt(${JSON.stringify(f.root)},${JSON.stringify(record.identity)});
                        }else{
                            const {readCleanupRecords}=await import(${JSON.stringify(resolve('scripts/cleanupLanes.ts'))});
                            readCleanupRecords(${JSON.stringify(f.root)});
                        }
                    }catch(caught){error=caught.message;}
                    console.log(JSON.stringify({swapped,foreignRead,error,opened:opened.length,closed:opened.every(fd=>closed.has(fd))}));
                `;
                const result = JSON.parse(
                    execFileSync(process.execPath, ['--input-type=module', '-e', program], {
                        cwd: f.root,
                        encoding: 'utf8',
                        env: githubAuthorizationGitEnv(),
                    })
                );
                expect(result.swapped).toBe(true);
                expect(result.foreignRead).toBe(false);
                expect(result.error).toBeDefined();
                expect(result.opened).toBeGreaterThan(0);
                expect(result.closed).toBe(true);
                expect(JSON.parse(readFileSync(target, 'utf8'))).toMatchObject(
                    route === 'guard receipt' ? { command: 'foreign payload' } : { reason: 'foreign payload' }
                );
            } finally {
                f.dispose();
                rmSync(foreign, { recursive: true });
            }
        }
    );

    it('requests only read permissions under the author identity for cleanup', async () => {
        const requests: Array<Parameters<typeof authenticateRole>[0]> = [];
        const refused = new Error('stop before authentication');
        await expect(
            authenticateCleanup('/repo', async (input) => {
                requests.push(input);
                throw refused;
            })
        ).rejects.toBe(refused);
        expect(requests).toEqual([
            {
                primaryRoot: '/repo',
                role: 'author',
                permissions: {
                    contents: 'read',
                    pull_requests: 'read',
                    issues: 'read',
                },
            },
        ]);
    });
    // Measured alone: ~0.9 s and ~130 synchronous git spawns, all inherent to the native no-force removal.
    // 30 s keeps a ~30x margin for a loaded machine, where this case exceeded the 5 s default.
    it(
        'removes a clean merged author and legacy detached review lane through native no-force Git',
        { timeout: 30_000 },
        () => {
            const f = fixture();
            try {
                const review = join(f.root, '.agents/review-worktrees/review-42');
                f.git(['worktree', 'add', '--detach', review, f.head]);
                const outcomes = cleanupLanes(f.port);
                expect(outcomes.filter((outcome) => outcome.status === 'removed')).toHaveLength(2);
                expect(existsSync(f.lane)).toBe(false);
                expect(existsSync(review)).toBe(false);
                expect(f.git(['branch', '--list', 'fix/fixture'])).toContain('fix/fixture');
                expect(readCleanupRecords(f.root).every((record) => record.status === 'removed')).toBe(true);
            } finally {
                f.dispose();
            }
        }
    );

    // Real-Git fixture cases exceeded the 5 s default on a loaded host.
    it.each(
        ['author', 'review', 'replacement'].flatMap((route) =>
            [
                { name: 'non-main base', invalid: { baseRefName: 'feature/still-open' } },
                { name: 'unknown base', invalid: { baseRefName: null } },
                { name: 'missing base', invalid: { baseRefName: undefined } },
                { name: 'missing timestamp', invalid: { mergedAt: undefined } },
                { name: 'null timestamp', invalid: { mergedAt: null } },
                { name: 'blank timestamp', invalid: { mergedAt: '' } },
                { name: 'invalid timestamp', invalid: { mergedAt: 'not-a-timestamp' } },
                { name: 'nonexistent calendar date', invalid: { mergedAt: '2026-02-30T00:00:00Z' } },
            ].map((proof) => ({ route, ...proof }))
        )
    )('retains $name for the $route route with a durable reason', { timeout: 30_000 }, ({ route, invalid }) => {
        const f = fixture();
        try {
            const target = route === 'review' ? join(f.root, '.agents/review-worktrees/review-42') : f.lane;
            if (route === 'review') {
                f.git(['worktree', 'add', '--detach', target, f.head]);
            }
            if (route === 'replacement') {
                f.pr.state = 'CLOSED';
                f.pr.mergedAt = null;
                f.port.removal.comments = () => [
                    {
                        body: 'Superseded by #99.',
                        authorNodeId: AUTHOR_BOT_NODE_ID,
                        authorType: 'Bot',
                        authorLogin: 'fixture',
                        createdAt: '2026-08-15T00:00:00Z',
                    },
                ];
                f.port.removal.replacement = (number) =>
                    Object.assign(
                        { number, state: 'MERGED', baseRefName: 'main', mergedAt: '2026-08-20T00:00:00Z' },
                        invalid
                    );
            } else {
                Object.assign(f.pr, invalid);
            }
            const outcome = cleanupLanes(f.port).find((item) => item.lane === target);
            expect(outcome?.status).toBe('protected');
            expect(existsSync(target)).toBe(true);
            expect(readCleanupRecords(f.root).find((record) => record.identity.path === target)?.reason).not.toBe('');
        } finally {
            f.dispose();
        }
    });

    it('removes a closed stack lane only when its truthful replacement merged into main', () => {
        const f = fixture();
        try {
            f.pr.state = 'CLOSED';
            f.pr.mergedAt = null;
            f.pr.baseRefName = 'feature/old-parent';
            f.port.removal.comments = () => [
                {
                    body: 'Superseded by #99.',
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorType: 'Bot',
                    authorLogin: 'fixture',
                    createdAt: '2026-08-15T00:00:00Z',
                },
            ];
            f.port.removal.replacement = (number) => ({
                number,
                state: 'MERGED',
                baseRefName: 'main',
                mergedAt: '2026-08-20T00:00:00Z',
            });
            expect(cleanupLanes(f.port)[0]?.status).toBe('removed');
            expect(existsSync(f.lane)).toBe(false);
        } finally {
            f.dispose();
        }
    });

    it.each([
        'dirty',
        'untracked',
        'ignored',
        'active cwd',
        'open file',
        'operation',
        'foreign lock',
        'open PR',
        'unmerged',
        'wrong head',
        'ambiguous',
    ])('retains %s with a durable reason and retries only after backoff', (condition) => {
        const f = fixture();
        try {
            if (condition === 'dirty') {
                writeFileSync(join(f.lane, 'tracked'), 'changed');
            }
            if (condition === 'untracked') {
                writeFileSync(join(f.lane, 'notes'), 'keep');
            }
            if (condition === 'ignored') {
                writeFileSync(join(f.lane, '.env'), 'keep');
            }
            if (condition === 'active cwd' || condition === 'open file') {
                f.port.removal.active = () => true;
            }
            if (condition === 'operation') {
                writeFileSync(f.git(['-C', f.lane, 'rev-parse', '--git-path', 'MERGE_HEAD']), f.head);
            }
            if (condition === 'foreign lock') {
                f.git(['worktree', 'unlock', f.lane]);
                f.git(['worktree', 'lock', '--reason', 'foreign', f.lane]);
            }
            if (condition === 'open PR') {
                f.pr.state = 'OPEN';
                f.pr.mergedAt = null;
            }
            if (condition === 'unmerged') {
                f.pr.state = 'CLOSED';
                f.pr.mergedAt = null;
                f.port.removal.comments = () => [];
            }
            if (condition === 'wrong head') {
                f.pr.headRefOid = '1'.repeat(40);
            }
            if (condition === 'ambiguous') {
                f.port.removal.pullRequests = () => [f.pr, { ...f.pr, number: 43 }];
            }
            expect(cleanupLanes(f.port)[0]).toMatchObject({ status: 'protected' });
            expect(existsSync(f.lane)).toBe(true);
            const [record] = readCleanupRecords(f.root);
            expect(record?.reason).not.toBe('');
            expect(record?.attempts).toBe(0);
            cleanupLanes({ ...f.port, now: () => f.port.now() + 1 });
            expect(readCleanupRecords(f.root)[0]?.nextAttemptAt).toBe(record?.nextAttemptAt);
        } finally {
            f.dispose();
        }
    });

    it('retains primary and outside worktrees and never trusts a queued path after its HEAD changes', () => {
        const f = fixture();
        try {
            const foreign = join(f.root, 'foreign');
            f.git(['worktree', 'add', '-b', 'foreign', foreign]);
            cleanupLanes(f.port, undefined, true);
            f.git(['-C', f.lane, 'commit', '--allow-empty', '-m', 'successor']);
            const outcome = cleanupLanes(f.port);
            expect(outcome[0]?.reason).toContain('replaced a previous cleanup identity');
            expect(existsSync(f.lane)).toBe(true);
            expect(existsSync(foreign)).toBe(true);
            expect(existsSync(join(f.root, '.git'))).toBe(true);
        } finally {
            f.dispose();
        }
    });

    it('retries only an existing queued lane after activity clears', () => {
        const f = fixture();
        try {
            cleanupLanes(f.port, undefined, true);
            const sibling = join(f.root, '.agents/worktrees/unqueued');
            f.git(['worktree', 'add', '-b', 'fix/unqueued', sibling]);
            let active = true;
            const port = { ...f.port, removal: { ...f.port.removal, active: () => active } };

            expect(retryQueuedLanes(port)[0]?.status).toBe('protected');
            expect(existsSync(f.lane)).toBe(true);
            active = false;
            f.advance();
            expect(retryQueuedLanes(port)[0]?.status).toBe('removed');
            expect(existsSync(f.lane)).toBe(false);
            expect(existsSync(sibling)).toBe(true);
            expect(f.git(['worktree', 'list', '--porcelain'])).toContain(sibling);
            expect(readCleanupRecords(f.root).some((record) => record.identity.path === sibling)).toBe(false);
        } finally {
            f.dispose();
        }
    });

    it('does not spend a stale request on a replacement directory holding the same branch/head', () => {
        const f = fixture();
        try {
            cleanupLanes(f.port, undefined, true);
            f.git(['worktree', 'unlock', f.lane]);
            f.git(['worktree', 'remove', f.lane]);
            f.git(['worktree', 'add', f.lane, 'fix/fixture']);
            expect(cleanupLanes(f.port)[0]?.status).toBe('protected');
            expect(existsSync(f.lane)).toBe(true);
            f.advance();
            expect(cleanupLanes(f.port)[0]?.status).toBe('removed');
        } finally {
            f.dispose();
        }
    });

    it('keeps API refusal pending without hammering later lanes, then a fresh worker proves merge before removal', () => {
        const f = fixture();
        try {
            let calls = 0;
            f.port.removal.pullRequests = () => {
                calls += 1;
                throw new Error('GitHub unavailable');
            };
            expect(cleanupLanes(f.port)[0]?.status).toBe('pending');
            expect(calls).toBe(1);
            expect(readCleanupRecords(f.root)[0]?.nextAttemptAt).toBeGreaterThan(f.port.now());
            cleanupLanes(f.port);
            expect(calls).toBe(1);
            const freshPort = {
                ...f.port,
                removal: {
                    ...f.port.removal,
                    pullRequests: () => {
                        calls += 1;
                        return [f.pr];
                    },
                },
            };
            f.advance();
            expect(cleanupLanes(freshPort)[0]?.status).toBe('removed');
            expect(calls).toBe(3); // both native ownership snapshots read fresh live proof
        } finally {
            f.dispose();
        }
    });

    it('keeps protected checks on cadence and a successful delivery wakes the exact head without bypassing API backoff', () => {
        const f = fixture();
        try {
            f.pr.state = 'OPEN';
            f.pr.mergedAt = null;
            for (let attempt = 0; attempt < 8; attempt += 1) {
                cleanupLanes(f.port);
                expect(readCleanupRecords(f.root)[0]?.nextAttemptAt).toBe(f.port.now() + cleanupBackoff(1));
                f.advance();
            }
            cleanupLanes(f.port);
            f.pr.state = 'MERGED';
            f.pr.mergedAt = '2026-10-28T00:00:00Z';
            expect(cleanupLanes(f.port, f.head)[0]?.status).toBe('removed');
        } finally {
            f.dispose();
        }
        const blocked = fixture();
        try {
            let reads = 0;
            blocked.port.removal.pullRequests = () => {
                reads += 1;
                throw new Error('GitHub unavailable');
            };
            cleanupLanes(blocked.port);
            expect(cleanupLanes(blocked.port, blocked.head)[0]?.status).toBe('pending');
            expect(reads).toBe(1);
            expect(existsSync(blocked.lane)).toBe(true);
        } finally {
            blocked.dispose();
        }
    }, 30_000);

    it('resets the attempt count to zero when an attempt ends in a safety refusal', () => {
        const f = fixture();
        try {
            f.pr.state = 'OPEN';
            f.pr.mergedAt = null;
            cleanupLanes(f.port);
            expect(readCleanupRecords(f.root)[0]?.status).toBe('protected');
            expect(readCleanupRecords(f.root)[0]?.attempts).toBe(0);
        } finally {
            f.dispose();
        }
    });

    it('keeps an unreadable replacement answer pending and trips the inspection circuit', () => {
        const f = fixture();
        try {
            f.pr.state = 'CLOSED';
            f.pr.mergedAt = null;
            f.port.removal.comments = () => [
                {
                    body: 'Superseded by #99.',
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorType: 'Bot',
                    authorLogin: 'fixture',
                    createdAt: '2026-08-15T00:00:00Z',
                },
            ];
            // The real REST reader: GitHub answering with an error page instead of JSON.
            f.port.removal.replacement = shellPort({
                capture: (_command, args) => (args.includes('nameWithOwner') ? 'jcosta33/sourdaw' : '<html>502</html>'),
                run: () => {},
            }).replacement;
            expect(() => f.port.removal.replacement(99)).toThrow(/^PR #99 query returned invalid JSON$/);

            const [outcome] = cleanupLanes(f.port);

            expect(outcome).toMatchObject({ status: 'pending', reason: 'PR #99 query returned invalid JSON' });
            const [record] = readCleanupRecords(f.root);
            expect(record?.attempts).toBe(1);
            const circuitPath = join(cleanupDirectory(f.root), 'inspection-backoff.json');
            expect(JSON.parse(readFileSync(circuitPath, 'utf8'))).toEqual({
                nextAttemptAt: record?.nextAttemptAt,
                reason: 'PR #99 query returned invalid JSON',
            });
            expect(existsSync(f.lane)).toBe(true);
        } finally {
            f.dispose();
        }
    });

    it('protects a dirty lane as a safety refusal without tripping the inspection circuit', () => {
        const f = fixture();
        try {
            writeFileSync(join(f.lane, 'tracked'), 'uncommitted');

            expect(cleanupLanes(f.port)[0]).toMatchObject({ status: 'protected', reason: 'worktree is dirty' });
            expect(readCleanupRecords(f.root)[0]?.attempts).toBe(0);
            expect(existsSync(join(cleanupDirectory(f.root), 'inspection-backoff.json'))).toBe(false);
            expect(readFileSync(join(f.lane, 'tracked'), 'utf8')).toBe('uncommitted');
        } finally {
            f.dispose();
        }
    });

    it('protects a review lane whose head belongs to another pull request without tripping the circuit', () => {
        const f = fixture();
        try {
            const review = join(f.root, '.agents/review-worktrees/review-42');
            f.git(['worktree', 'add', '--detach', review, f.head]);
            f.port.removal.commitPullRequests = () => [{ ...f.pr, number: 43 }];

            const outcome = cleanupLanes(f.port).find((item) => item.lane === review);

            expect(outcome).toMatchObject({
                status: 'protected',
                reason: `PR head ${f.head} does not match lane PR #42`,
            });
            expect(existsSync(review)).toBe(true);
            expect(existsSync(join(cleanupDirectory(f.root), 'inspection-backoff.json'))).toBe(false);
        } finally {
            f.dispose();
        }
    });

    it('schedules a safety refusal one backoff step out even after a generic failure', () => {
        const f = fixture();
        try {
            const pullRequests = f.port.removal.pullRequests;
            f.port.removal.pullRequests = () => {
                throw new Error('GitHub unavailable');
            };
            cleanupLanes(f.port);
            expect(readCleanupRecords(f.root)[0]?.attempts).toBe(1);
            f.advance();
            f.port.removal.pullRequests = pullRequests;
            f.pr.state = 'OPEN';
            f.pr.mergedAt = null;
            cleanupLanes(f.port);
            const record = readCleanupRecords(f.root)[0];
            expect(record?.status).toBe('protected');
            expect(record?.attempts).toBe(0);
            expect(record?.nextAttemptAt).toBe(f.port.now() + cleanupBackoff(1));
        } finally {
            f.dispose();
        }
    });

    it('backs off one step after a generic failure that follows many protected retries', () => {
        const f = fixture();
        try {
            f.pr.state = 'OPEN';
            f.pr.mergedAt = null;
            for (let attempt = 0; attempt < 10; attempt += 1) {
                cleanupLanes(f.port);
                f.advance();
            }
            f.port.removal.pullRequests = () => {
                throw new Error('GitHub unavailable');
            };
            cleanupLanes(f.port);
            const expected = f.port.now() + cleanupBackoff(1);
            const record = readCleanupRecords(f.root)[0];
            const circuit = JSON.parse(readFileSync(join(cleanupDirectory(f.root), 'inspection-backoff.json'), 'utf8'));
            expect(record?.status).toBe('pending');
            expect(record?.nextAttemptAt).toBe(expected);
            expect(circuit.nextAttemptAt).toBe(expected);
        } finally {
            f.dispose();
        }
    }, 30_000);

    it('still grows backoff across consecutive generic failures', () => {
        const f = fixture();
        try {
            f.port.removal.pullRequests = () => {
                throw new Error('GitHub unavailable');
            };
            const circuitPath = join(cleanupDirectory(f.root), 'inspection-backoff.json');
            cleanupLanes(f.port);
            expect(readCleanupRecords(f.root)[0]?.nextAttemptAt).toBe(f.port.now() + cleanupBackoff(1));
            f.advance();
            cleanupLanes(f.port);
            const expected = f.port.now() + cleanupBackoff(2);
            expect(readCleanupRecords(f.root)[0]?.nextAttemptAt).toBe(expected);
            expect(JSON.parse(readFileSync(circuitPath, 'utf8')).nextAttemptAt).toBe(expected);
        } finally {
            f.dispose();
        }
    }, 30_000);

    it('preserves the author lock when native removal fails after its final unlock', () => {
        const f = fixture();
        try {
            f.port.removal.remove = () => {
                throw new Error('native removal refused');
            };
            expect(cleanupLanes(f.port)[0]?.status).toBe('pending');
            expect(f.port.removal.worktrees().find((lane) => lane.path === f.lane)?.lockReason).toBe(
                AUTHOR_LOCK_REASON
            );
        } finally {
            f.dispose();
        }
    });

    it('reconciles a killed worker after native removal and clears only its original guard receipt', async () => {
        const f = fixture();
        try {
            writeGuardFailureReceipt(f.root, guardReceipt(f.head));
            const script = `
                const {cleanupLanes, withCleanupLock} = await import(${JSON.stringify(resolve('scripts/cleanupLanes.ts'))});
                const {shellPort,capture:nativeCapture} = await import(${JSON.stringify(resolve('scripts/removeLane.ts'))});
                const {execFileSync} = await import('node:child_process');
                const root = ${JSON.stringify(f.root)};
                const shell = {capture:(command,args,options)=>{if(command==='ps')return nativeCapture(command,args,options);const out=execFileSync(command,args,{cwd:root,encoding:'utf8'});return options?.preserveStdout?out:out.trim()},
                    run:(command,args)=>execFileSync(command,args,{cwd:root})};
                const native = shellPort(shell, root);
                const removal = {...native,fetch:()=>{},repository:()=> 'jcosta33/sourdaw',currentDirectory:()=>root,active:()=>false,
                    pullRequests:()=>[${JSON.stringify(f.pr)}],remoteHead:()=>undefined,
                    remove:(path)=>{native.remove(path);process.kill(process.pid,'SIGKILL')}};
                cleanupLanes({primaryRoot:root,removal,now:()=>1000,serialize:op=>withCleanupLock(root,shell,op),log:()=>{}});
            `;
            const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
                cwd: f.root,
                env: githubAuthorizationGitEnv(),
                stdio: 'pipe',
            });
            const [, signal] = await once(child, 'exit');
            expect(signal).toBe('SIGKILL');
            expect(existsSync(f.lane)).toBe(false);
            expect(existsSync(guardFailureReceiptPath(f.root, 'author'))).toBe(true);
            expect(readCleanupRecords(f.root)[0]).toMatchObject({ status: 'pending', attempts: 1 });
            f.advance();
            expect(cleanupLanes(f.port)[0]?.status).toBe('removed');
            expect(readCleanupRecords(f.root)[0]?.status).toBe('removed');
            expect(existsSync(guardFailureReceiptPath(f.root, 'author'))).toBe(false);
        } finally {
            f.dispose();
        }
    });

    it('keeps a reported guard-receipt clearing error an inspection failure', () => {
        const f = fixture();
        const clear = vi.spyOn(resourceGuard, 'clearGuardFailureReceiptIfUnchanged');
        try {
            writeGuardFailureReceipt(f.root, guardReceipt(f.head));
            clear.mockReturnValueOnce({ status: 'error', message: 'EACCES: permission denied' });
            expect(cleanupLanes(f.port)[0]).toMatchObject({
                status: 'pending',
                reason: 'EACCES: permission denied',
            });
            expect(existsSync(join(cleanupDirectory(f.root), 'inspection-backoff.json'))).toBe(true);
        } finally {
            clear.mockRestore();
            f.dispose();
        }
    });

    it('retries failed post-removal guard housekeeping in a fresh worker scan', () => {
        const f = fixture();
        const clear = vi.spyOn(resourceGuard, 'clearGuardFailureReceiptIfUnchanged');
        try {
            writeGuardFailureReceipt(f.root, guardReceipt(f.head));
            clear.mockImplementationOnce(() => {
                throw new Error('guard bookkeeping temporarily unavailable');
            });
            expect(cleanupLanes(f.port)[0]).toMatchObject({
                status: 'pending',
                reason: 'guard bookkeeping temporarily unavailable',
            });
            expect(existsSync(f.lane)).toBe(false);
            expect(f.port.removal.worktrees().some((lane) => lane.path === f.lane)).toBe(false);
            expect(existsSync(guardFailureReceiptPath(f.root, 'author'))).toBe(true);
            f.advance();
            const fresh = {
                ...f.port,
                removal: {
                    ...f.port.removal,
                    pullRequests: () => {
                        throw new Error('no PR lookup after removal');
                    },
                },
            };
            expect(cleanupLanes(fresh)[0]?.status).toBe('removed');
            expect(readCleanupRecords(f.root)[0]?.status).toBe('removed');
            expect(existsSync(guardFailureReceiptPath(f.root, 'author'))).toBe(false);
        } finally {
            clear.mockRestore();
            f.dispose();
        }
    });

    it('retires interrupted bookkeeping when a registered replacement cannot be identified', () => {
        const f = fixture();
        const clear = vi.spyOn(resourceGuard, 'clearGuardFailureReceiptIfUnchanged');
        try {
            const registered = f.port.removal.worktrees().find((lane) => lane.path === f.lane);
            if (registered === undefined) {
                throw new Error('fixture lane missing');
            }
            writeGuardFailureReceipt(f.root, guardReceipt(f.head));
            const receiptPath = guardFailureReceiptPath(f.root, 'author');
            const receiptBytes = readFileSync(receiptPath);
            clear.mockImplementationOnce(() => {
                throw new Error('interrupted housekeeping');
            });
            expect(cleanupLanes(f.port)[0]?.status).toBe('pending');
            expect(readCleanupRecords(f.root)[0]?.removal?.guardFailure).toEqual(
                expect.objectContaining({ hash: createHash('sha256').update(receiptBytes).digest('hex') })
            );
            expect(existsSync(f.lane)).toBe(false);

            const replacement = join(f.root, 'replacement');
            mkdirSync(replacement);
            symlinkSync(replacement, f.lane, 'dir');
            const port = {
                ...f.port,
                removal: {
                    ...f.port.removal,
                    worktrees: () => [...f.port.removal.worktrees(), registered],
                },
            };
            f.advance();
            expect(retryQueuedLanes(port)[0]?.status).toBe('protected');
            expect(readCleanupRecords(f.root)[0]?.removal).toBeUndefined();
            expect(readFileSync(receiptPath)).toEqual(receiptBytes);

            rmSync(f.lane);
            f.advance();
            expect(retryQueuedLanes(f.port)[0]?.status).toBe('removed');
            expect(readFileSync(receiptPath)).toEqual(receiptBytes);
        } finally {
            clear.mockRestore();
            f.dispose();
        }
    });

    it('preserves the receipt when an unregistered replacement appears during backoff', () => {
        const f = fixture();
        const clear = vi.spyOn(resourceGuard, 'clearGuardFailureReceiptIfUnchanged');
        try {
            writeGuardFailureReceipt(f.root, guardReceipt(f.head));
            const receiptPath = guardFailureReceiptPath(f.root, 'author');
            const receiptBytes = readFileSync(receiptPath);
            clear.mockImplementationOnce(() => {
                throw new Error('interrupted housekeeping');
            });
            expect(cleanupLanes(f.port)[0]?.status).toBe('pending');
            expect(readCleanupRecords(f.root)[0]?.removal?.guardFailure).toEqual(
                expect.objectContaining({ hash: createHash('sha256').update(receiptBytes).digest('hex') })
            );
            expect(existsSync(f.lane)).toBe(false);
            mkdirSync(f.lane);
            expect(retryQueuedLanes(f.port)[0]?.status).toBe('protected');
            expect(readCleanupRecords(f.root)[0]?.removal).toBeUndefined();
            rmSync(f.lane, { recursive: true });
            f.advance();
            expect(retryQueuedLanes(f.port)[0]?.status).toBe('removed');
            expect(readFileSync(receiptPath)).toEqual(receiptBytes);
        } finally {
            clear.mockRestore();
            f.dispose();
        }
    });

    it('clears the original receipt when the queued path stays absent', () => {
        const f = fixture();
        const clear = vi.spyOn(resourceGuard, 'clearGuardFailureReceiptIfUnchanged');
        try {
            writeGuardFailureReceipt(f.root, guardReceipt(f.head));
            const receiptPath = guardFailureReceiptPath(f.root, 'author');
            const receiptBytes = readFileSync(receiptPath);
            clear.mockImplementationOnce(() => {
                throw new Error('interrupted housekeeping');
            });
            expect(cleanupLanes(f.port)[0]?.status).toBe('pending');
            expect(readCleanupRecords(f.root)[0]?.removal?.guardFailure).toEqual(
                expect.objectContaining({ hash: createHash('sha256').update(receiptBytes).digest('hex') })
            );
            expect(existsSync(f.lane)).toBe(false);
            f.advance();
            expect(retryQueuedLanes(f.port)[0]?.status).toBe('removed');
            expect(existsSync(receiptPath)).toBe(false);
        } finally {
            clear.mockRestore();
            f.dispose();
        }
    });

    it('reconciles older absent records without inventing authority to clear guard state', () => {
        const f = fixture();
        try {
            cleanupLanes(f.port, undefined, true);
            f.git(['worktree', 'unlock', f.lane]);
            f.git(['worktree', 'remove', f.lane]);
            writeGuardFailureReceipt(f.root, guardReceipt(f.head));
            f.advance();
            expect(cleanupLanes(f.port)[0]).toMatchObject({
                status: 'removed',
                reason: expect.stringContaining('unbound guard bookkeeping preserved'),
            });
            expect(existsSync(guardFailureReceiptPath(f.root, 'author'))).toBe(true);
        } finally {
            f.dispose();
        }
    });

    it('rechecks an atomically claimed receipt and preserves a concurrent replacement with identical bytes', () => {
        const f = fixture();
        const original = resourceGuard.clearGuardFailureReceiptIfUnchanged;
        const clear = vi.spyOn(resourceGuard, 'clearGuardFailureReceiptIfUnchanged');
        try {
            const receipt = guardReceipt(f.head);
            writeGuardFailureReceipt(f.root, receipt);
            clear.mockImplementationOnce((...args) => {
                writeGuardFailureReceipt(f.root, receipt);
                return original(...args);
            });
            expect(cleanupLanes(f.port)[0]).toMatchObject({
                status: 'protected',
                reason: 'guard bookkeeping changed during removal cleanup',
            });
            expect(existsSync(join(cleanupDirectory(f.root), 'inspection-backoff.json'))).toBe(false);
            expect(existsSync(f.lane)).toBe(false);
            const path = guardFailureReceiptPath(f.root, 'author');
            expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(receipt);
            f.advance();
            expect(cleanupLanes(f.port)[0]?.status).toBe('removed');
            expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(receipt);
        } finally {
            clear.mockRestore();
            f.dispose();
        }
    });

    it.each(['new guard receipt', 'same bytes in a new receipt', 'unregistered directory', 'registered worktree'])(
        'preserves %s when reconciling an interrupted removal',
        (replacement) => {
            const f = fixture();
            const clear = vi.spyOn(resourceGuard, 'clearGuardFailureReceiptIfUnchanged');
            try {
                const receipt = guardReceipt(f.head);
                writeGuardFailureReceipt(f.root, receipt);
                clear.mockImplementationOnce(() => {
                    throw new Error('interrupted housekeeping');
                });
                cleanupLanes(f.port);
                expect(existsSync(f.lane)).toBe(false);
                if (replacement === 'registered worktree') {
                    f.git(['worktree', 'add', f.lane, 'fix/fixture']);
                } else if (replacement === 'unregistered directory') {
                    mkdirSync(f.lane);
                    writeFileSync(join(f.lane, 'notes'), 'replacement work');
                } else {
                    writeGuardFailureReceipt(
                        f.root,
                        replacement === 'new guard receipt' ? guardReceipt(f.head, '2026-10-29T00:00:00Z') : receipt
                    );
                }
                const path = guardFailureReceiptPath(f.root, 'author');
                const bytes = readFileSync(path, 'utf8');
                f.advance();
                const outcomes = cleanupLanes(f.port);
                if (replacement.endsWith('directory') || replacement.endsWith('worktree')) {
                    expect(outcomes.every((outcome) => outcome.status === 'protected')).toBe(true);
                    expect(existsSync(f.lane)).toBe(true);
                } else {
                    expect(outcomes[0]?.status).toBe('removed');
                }
                expect(readFileSync(path, 'utf8')).toBe(bytes);
                if (replacement === 'unregistered directory') {
                    expect(readFileSync(join(f.lane, 'notes'), 'utf8')).toBe('replacement work');
                }
                if (replacement.endsWith('directory') || replacement.endsWith('worktree')) {
                    expect(readCleanupRecords(f.root).find((record) => record.attempts === 1)?.removal).toBeUndefined();
                    if (replacement === 'registered worktree') {
                        f.git(['worktree', 'remove', f.lane]);
                    } else {
                        rmSync(f.lane, { recursive: true });
                    }
                    f.advance();
                    cleanupLanes(f.port);
                    expect(readFileSync(path, 'utf8')).toBe(bytes);
                }
            } finally {
                clear.mockRestore();
                f.dispose();
            }
        }
    );

    it('retains a changed lane immediately before the native removal boundary', () => {
        const f = fixture();
        try {
            const unlock = f.port.removal.unlock;
            f.port.removal.unlock = (path) => {
                unlock(path);
                writeFileSync(join(path, 'late-notes'), 'keep');
            };
            expect(cleanupLanes(f.port)[0]?.status).toBe('protected');
            expect(readFileSync(join(f.lane, 'late-notes'), 'utf8')).toBe('keep');
        } finally {
            f.dispose();
        }
    });

    it('serializes competing workers and recovers a killed worker without losing its pending identity', async () => {
        const f = fixture();
        try {
            expect(() => withCleanupLock(f.root, f.shell, () => withCleanupLock(f.root, f.shell, () => {}))).toThrow(
                'already running'
            );
            const module = resolve('scripts/cleanupLanes.ts');
            const script = `
                const {cleanupLanes, withCleanupLock} = await import(${JSON.stringify(module)});
                const {shellPort,capture:nativeCapture} = await import(${JSON.stringify(resolve('scripts/removeLane.ts'))});
                const {execFileSync} = await import('node:child_process');
                const root = ${JSON.stringify(f.root)};
                const shell = { capture: (command,args,options) => {if(command==='ps')return nativeCapture(command,args,options);const out=execFileSync(command,args,{cwd:root,encoding:'utf8'});return options?.preserveStdout?out:out.trim()},
                    run: (command,args) => execFileSync(command,args,{cwd:root}) };
                const removal={...shellPort(shell,root),fetch:()=>{},repository:()=> 'jcosta33/sourdaw',currentDirectory:()=>root,active:()=>false,
                    pullRequests:()=>[${JSON.stringify(f.pr)}],remoteHead:()=>undefined,
                    remove:()=>process.kill(process.pid,'SIGKILL')};
                cleanupLanes({primaryRoot:root,removal,now:()=>1000,serialize:op=>withCleanupLock(root,shell,op),log:()=>{}});
            `;
            const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
                cwd: f.root,
                env: githubAuthorizationGitEnv(),
                stdio: 'pipe',
            });
            const [, signal] = await once(child, 'exit');
            expect(signal).toBe('SIGKILL');
            expect(readCleanupRecords(f.root)[0]).toMatchObject({ status: 'pending', attempts: 1 });
            expect(existsSync(f.lane)).toBe(true);
            f.advance();
            expect(cleanupLanes(f.port)[0]?.status).toBe('removed');
        } finally {
            f.dispose();
        }
    }, 30_000);

    it('reclaims a lock whose PID now belongs to a different live process lifetime', async () => {
        const f = fixture();
        const child = spawn(process.execPath, ['-e', "process.stdout.write('ready');setInterval(()=>{},1000)"], {
            stdio: 'pipe',
        });
        try {
            await once(child.stdout, 'data');
            installLock(f.root, {
                version: 1,
                pid: child.pid,
                token: randomUUID(),
                startedAt: '2000-01-01T00:00:00.000Z',
            });
            let operationRan = false;
            withCleanupLock(f.root, f.shell, () => {
                operationRan = true;
            });
            expect(operationRan).toBe(true);
            expect(f.git(['for-each-ref', '--format=%(objectname)', cleanupLockRef])).toBe('');
            expect(child.exitCode).toBeNull();
        } finally {
            child.kill();
            await once(child, 'exit');
            f.dispose();
        }
    });

    it('keeps the live original lock across caller locale and timezone drift', () => {
        const f = fixture();
        const environments: Array<{ command: string; options?: Parameters<ShellRunner['capture']>[2] }> = [];
        const caller = (timezone: string, locale: string): ShellRunner => ({
            ...f.shell,
            capture: (command, args, options) => {
                environments.push({ command, options });
                const env = { ...githubAuthorizationGitEnv(), TZ: timezone, LC_ALL: locale };
                if (options?.processClock === 'utc') {
                    env.TZ = 'UTC';
                    env.LC_ALL = 'C';
                }
                const result = execFileSync(command, args, {
                    cwd: f.root,
                    encoding: 'utf8',
                    env,
                });
                return options?.preserveStdout ? result : result.trim();
            },
        });
        try {
            let nestedRan = false;
            withCleanupLock(f.root, caller('UTC', 'C'), () => {
                const original = f.git(['rev-parse', '--verify', cleanupLockRef]);
                const owner = JSON.parse(f.git(['cat-file', 'blob', original]));
                expect(owner).toMatchObject({ pid: process.pid, startedAt: expect.stringMatching(/\.000Z$/) });
                expect(() =>
                    withCleanupLock(f.root, caller('America/Los_Angeles', 'de_DE.UTF-8'), () => {
                        nestedRan = true;
                    })
                ).toThrow('already running');
                expect(f.git(['rev-parse', '--verify', cleanupLockRef])).toBe(original);
            });
            expect(nestedRan).toBe(false);
            expect(environments.filter((entry) => entry.command === 'ps')).toHaveLength(3);
            for (const entry of environments.filter((item) => item.command === 'ps')) {
                expect(entry.options).toMatchObject({ processClock: 'utc' });
            }
        } finally {
            f.dispose();
        }
    });

    it('reclaims only the exact lock ref of a conclusively dead owner', async () => {
        const f = fixture();
        const child = spawn(process.execPath, ['-e', ''], { stdio: 'pipe' });
        try {
            const pid = child.pid;
            await once(child, 'exit');
            installLock(f.root, { version: 1, pid, token: randomUUID(), startedAt: '2000-01-01T00:00:00.000Z' });
            let operationRan = false;
            withCleanupLock(f.root, f.shell, () => {
                operationRan = true;
            });
            expect(operationRan).toBe(true);
            expect(f.git(['for-each-ref', '--format=%(objectname)', cleanupLockRef])).toBe('');
        } finally {
            f.dispose();
        }
    });

    it.each([
        { label: 'missing lifetime', fields: { startedAt: undefined } },
        { label: 'malformed lifetime', fields: { startedAt: 'not-a-time' } },
        { label: 'nonexistent calendar lifetime', fields: { startedAt: '2026-02-30T00:00:00.000Z' } },
        { label: 'missing token', fields: { token: undefined } },
        { label: 'malformed PID', fields: { pid: 0 } },
    ])('preserves a lock with $label and does not enter the operation', ({ fields }) => {
        const f = fixture();
        try {
            const original = installLock(f.root, {
                version: 1,
                pid: process.pid,
                token: randomUUID(),
                startedAt: '2000-01-01T00:00:00.000Z',
                ...fields,
            });
            let operationRan = false;
            expect(() =>
                withCleanupLock(f.root, f.shell, () => {
                    operationRan = true;
                })
            ).toThrow('unknown');
            expect(operationRan).toBe(false);
            expect(f.git(['rev-parse', '--verify', cleanupLockRef])).toBe(original);
            expect(readFileSync(join(f.lane, 'tracked'), 'utf8')).toBe('original');
        } finally {
            f.dispose();
        }
    });

    it.each(['missing', 'malformed', 'denied'])('preserves lock and work when lifetime inspection is %s', (state) => {
        const f = fixture();
        try {
            const original = installLock(f.root, {
                version: 1,
                pid: process.pid,
                token: randomUUID(),
                startedAt: '2000-01-01T00:00:00.000Z',
            });
            let queries = 0;
            let operationRan = false;
            const uncertain = {
                ...f.shell,
                capture: (command: string, args: string[], options?: Parameters<ShellRunner['capture']>[2]) => {
                    if (command === 'ps' && ++queries === 2) {
                        if (state === 'denied') {
                            throw new Error('permission denied');
                        }
                        return state === 'missing' ? '' : 'unreadable process lifetime';
                    }
                    return f.shell.capture(command, args, options);
                },
            };
            expect(() =>
                withCleanupLock(f.root, uncertain, () => {
                    operationRan = true;
                })
            ).toThrow('unknown');
            expect(operationRan).toBe(false);
            expect(f.git(['rev-parse', '--verify', cleanupLockRef])).toBe(original);
            expect(existsSync(f.lane)).toBe(true);
        } finally {
            f.dispose();
        }
    });

    it('does not acquire a lock when its own process lifetime cannot be inspected', () => {
        const f = fixture();
        try {
            const uncertain = {
                ...f.shell,
                capture: (command: string, args: string[]) => {
                    if (command === 'ps') {
                        throw new Error('inspection unavailable');
                    }
                    return f.shell.capture(command, args);
                },
            };
            let operationRan = false;
            expect(() =>
                withCleanupLock(f.root, uncertain, () => {
                    operationRan = true;
                })
            ).toThrow('unknown');
            expect(operationRan).toBe(false);
            expect(f.git(['for-each-ref', '--format=%(objectname)', cleanupLockRef])).toBe('');
        } finally {
            f.dispose();
        }
    });

    it.each(
        ['current', 'owner'].flatMap((stage) =>
            ['timeout', 'diagnostic', 'failure'].map((failure) => ({ stage, failure }))
        )
    )('keeps the native bounded inspection fail-closed for $stage $failure', ({ stage, failure }) => {
        const f = fixture();
        try {
            const program = `
                    import cp from 'node:child_process';
                    import {syncBuiltinESMExports} from 'node:module';
                    const root=${JSON.stringify(f.root)},stage=${JSON.stringify(stage)},failure=${JSON.stringify(failure)};
                    const original=cp.spawnSync;
                    let samples=0,inspection;
                    cp.spawnSync=(command,args,options)=>{
                        if(command==='ps'||command==='/bin/ps') {
                            samples++;
                            if(stage==='current'||samples===2) {
                                inspection={command,timeout:options.timeout,locale:options.env.LC_ALL,timezone:options.env.TZ};
                                const result={pid:process.pid,output:[null,'Fri Oct 30 00:00:00 2026',''],stdout:'Fri Oct 30 00:00:00 2026',stderr:'',status:0,signal:null};
                                if(failure==='timeout')result.error=Object.assign(new Error('inspection timed out'),{code:'ETIMEDOUT'});
                                if(failure==='diagnostic')result.stderr='inspection incomplete';
                                if(failure==='failure'){result.status=1;result.stderr='permission denied';}
                                return result;
                            }
                        }
                        return original(command,args,options);
                    };
                    syncBuiltinESMExports();
                    const {withCleanupLock}=await import(${JSON.stringify(resolve('scripts/cleanupLanes.ts'))});
                    const {capture}=await import(${JSON.stringify(resolve('scripts/removeLane.ts'))});
                    const git=(args,input)=>cp.execFileSync('git',['-C',root,...args],{encoding:'utf8',input}).trim();
                    const owner={version:1,pid:process.pid,token:${JSON.stringify(randomUUID())},startedAt:'2000-01-01T00:00:00.000Z'};
                    const initial=git(['hash-object','-w','--stdin'],JSON.stringify(owner));
                    git(['update-ref',${JSON.stringify(cleanupLockRef)},initial]);
                    const shell={capture:(command,args,options)=>command==='ps'?capture(command,args,options):cp.execFileSync(command,args,{cwd:root,encoding:'utf8'}).trim(),run:(command,args)=>cp.execFileSync(command,args,{cwd:root})};
                    let ran=false,error;
                    try{withCleanupLock(root,shell,()=>{ran=true;});}catch(caught){error=caught.message;}
                    console.log(JSON.stringify({ran,error,inspection,initial,current:git(['rev-parse',${JSON.stringify(cleanupLockRef)}])}));
                `;
            const result = JSON.parse(
                execFileSync(process.execPath, ['--input-type=module', '-e', program], {
                    cwd: f.root,
                    encoding: 'utf8',
                    env: { ...githubAuthorizationGitEnv(), TZ: 'America/Los_Angeles', LC_ALL: 'de_DE.UTF-8' },
                })
            );
            expect(result.ran).toBe(false);
            expect(result.error).toContain('unknown');
            expect(result.current).toBe(result.initial);
            expect(result.inspection).toEqual({
                command: process.platform === 'darwin' ? '/bin/ps' : 'ps',
                timeout: 5_000,
                locale: 'C',
                timezone: 'UTC',
            });
            expect(existsSync(f.lane)).toBe(true);
        } finally {
            f.dispose();
        }
    });

    it('retains the lock on unknown PID access instead of inferring owner death', () => {
        const f = fixture();
        const kill = vi.spyOn(process, 'kill');
        try {
            const original = installLock(f.root, {
                version: 1,
                pid: process.pid,
                token: randomUUID(),
                startedAt: '2000-01-01T00:00:00.000Z',
            });
            kill.mockImplementationOnce(() => {
                throw Object.assign(new Error('denied'), { code: 'EPERM' });
            });
            let operationRan = false;
            expect(() =>
                withCleanupLock(f.root, f.shell, () => {
                    operationRan = true;
                })
            ).toThrow('unknown');
            expect(operationRan).toBe(false);
            expect(f.git(['rev-parse', '--verify', cleanupLockRef])).toBe(original);
        } finally {
            kill.mockRestore();
            f.dispose();
        }
    });

    it.each(['acquire', 'release'])('never overwrites a contending Git ref during %s', (stage) => {
        const f = fixture();
        try {
            let competing = '';
            let operationRan = false;
            const compete = () =>
                installLock(f.root, {
                    version: 1,
                    pid: process.pid,
                    token: randomUUID(),
                    startedAt: '2000-01-01T00:00:00.000Z',
                });
            const shell = {
                ...f.shell,
                run: (command: string, args: string[]) => {
                    if (stage === 'acquire' && args[0] === 'update-ref' && args[1] === cleanupLockRef) {
                        competing = compete();
                    }
                    f.shell.run(command, args);
                },
            };
            expect(() =>
                withCleanupLock(f.root, shell, () => {
                    operationRan = true;
                    if (stage === 'release') {
                        competing = compete();
                    }
                })
            ).toThrow();
            expect(operationRan).toBe(stage === 'release');
            expect(f.git(['rev-parse', '--verify', cleanupLockRef])).toBe(competing);
        } finally {
            f.dispose();
        }
    });

    it('caps retry backoff without persisting secret-shaped errors', () => {
        expect(cleanupBackoff(1)).toBe(300_000);
        expect(cleanupBackoff(100)).toBe(86_400_000);
        const f = fixture();
        try {
            f.port.removal.pullRequests = () => {
                throw new Error(['gh', 'p_', 'private'].join(''));
            };
            cleanupLanes(f.port);
            expect(readCleanupRecords(f.root)[0]?.reason).toBe('inspection failed (private details withheld)');
        } finally {
            f.dispose();
        }
    });
});

describe('absent registered lane folder', { timeout: 30_000 }, () => {
    it('retires an absent merged author-locked lane, keeps its branch, and clears its guard receipt', () => {
        const f = fixture();
        try {
            writeGuardFailureReceipt(f.root, guardReceipt(f.head));
            rmSync(f.lane, { recursive: true });

            const outcomes = cleanupLanes(f.port);

            expect(outcomes).toHaveLength(1);
            expect(outcomes[0]).toMatchObject({ lane: f.lane, status: 'removed' });
            expect(f.port.removal.worktrees().some((lane) => lane.path === f.lane)).toBe(false);
            expect(f.git(['branch', '--list', 'fix/fixture'])).toContain('fix/fixture');
            expect(readCleanupRecords(f.root)[0]?.status).toBe('removed');
            expect(existsSync(guardFailureReceiptPath(f.root, 'author'))).toBe(false);
        } finally {
            f.dispose();
        }
    });

    it('retires an absent superseded author-locked lane whose replacement merged into main', () => {
        const f = fixture();
        try {
            f.pr.state = 'CLOSED';
            f.pr.mergedAt = null;
            f.pr.baseRefName = 'feature/old-parent';
            f.port.removal.comments = () => [
                {
                    body: 'Superseded by #99.',
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorType: 'Bot',
                    authorLogin: 'fixture',
                    createdAt: '2026-08-15T00:00:00Z',
                },
            ];
            f.port.removal.replacement = (number) => ({
                number,
                state: 'MERGED',
                baseRefName: 'main',
                mergedAt: '2026-08-20T00:00:00Z',
            });
            rmSync(f.lane, { recursive: true });

            const outcomes = cleanupLanes(f.port);

            expect(outcomes[0]).toMatchObject({ lane: f.lane, status: 'removed' });
            expect(f.port.removal.worktrees().some((lane) => lane.path === f.lane)).toBe(false);
            expect(f.git(['branch', '--list', 'fix/fixture'])).toContain('fix/fixture');
        } finally {
            f.dispose();
        }
    });

    it('retires an absent registered lane even when .agents/worktrees itself was removed', () => {
        const f = fixture();
        try {
            rmSync(join(f.root, '.agents/worktrees'), { recursive: true });

            const outcomes = cleanupLanes(f.port);

            expect(outcomes[0]).toMatchObject({ lane: f.lane, status: 'removed' });
            expect(f.port.removal.worktrees().some((lane) => lane.path === f.lane)).toBe(false);
            expect(f.git(['branch', '--list', 'fix/fixture'])).toContain('fix/fixture');
        } finally {
            f.dispose();
        }
    });

    it.each([
        ['open PR', 'PR #42 is still active'],
        ['closed unmerged', 'PR #42 is closed without a supersession receipt'],
        ['wrong head', 'branch fix/fixture head ownership is unproven'],
        ['operation', 'worktree has an active merge'],
        ['foreign lock', 'worktree is locked or shared'],
        ['active process', 'worktree is active in another process'],
    ])(
        'preserves %s refusal on an absent lane without tripping the inspection circuit',
        (condition, expectedReason) => {
            const f = fixture();
            try {
                if (condition === 'open PR') {
                    f.pr.state = 'OPEN';
                    f.pr.mergedAt = null;
                } else if (condition === 'closed unmerged') {
                    f.pr.state = 'CLOSED';
                    f.pr.mergedAt = null;
                    f.port.removal.comments = () => [];
                } else if (condition === 'wrong head') {
                    f.pr.headRefOid = '1'.repeat(40);
                } else if (condition === 'operation') {
                    writeFileSync(join(f.root, '.git/worktrees/author/MERGE_HEAD'), `${f.head}\n`);
                } else if (condition === 'foreign lock') {
                    f.git(['worktree', 'unlock', f.lane]);
                    f.git(['worktree', 'lock', '--reason', 'foreign', f.lane]);
                } else if (condition === 'active process') {
                    f.port.removal.active = () => true;
                }
                rmSync(f.lane, { recursive: true });

                const [outcome] = cleanupLanes(f.port);

                expect(outcome).toMatchObject({ lane: f.lane, status: 'protected', reason: expectedReason });
                const registered = f.port.removal.worktrees().find((lane) => lane.path === f.lane);
                expect(registered).toBeDefined();
                expect(registered?.lockReason).toBe(condition === 'foreign lock' ? 'foreign' : AUTHOR_LOCK_REASON);
                const [record] = readCleanupRecords(f.root);
                expect(record?.attempts).toBe(0);
                expect(existsSync(join(cleanupDirectory(f.root), 'inspection-backoff.json'))).toBe(false);
            } finally {
                f.dispose();
            }
        }
    );

    it('refuses an absent lane outside managed roots', () => {
        const f = fixture();
        try {
            const outside = join(f.root, 'elsewhere/author');
            mkdirSync(join(outside, '..'), { recursive: true });
            f.git(['worktree', 'add', '-b', 'fix/outside', outside]);
            f.git(['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, outside]);
            rmSync(outside, { recursive: true });

            const outcomes = cleanupLanes(f.port);

            expect(outcomes.find((item) => item.lane === outside)).toBeUndefined();
            const registered = f.port.removal.worktrees().find((lane) => lane.path === outside);
            expect(registered?.lockReason).toBe(AUTHOR_LOCK_REASON);
            expect(readCleanupRecords(f.root).some((record) => record.identity.path === outside)).toBe(false);
        } finally {
            f.dispose();
        }
    });

    it('refuses a dangling symlink at a registered managed path', () => {
        const f = fixture();
        try {
            rmSync(f.lane, { recursive: true });
            symlinkSync(join(f.root, 'missing-target'), f.lane);

            const [outcome] = cleanupLanes(f.port);

            expect(outcome).toMatchObject({ lane: f.lane, status: 'protected' });
            expect(outcome?.reason).toContain('ENOENT');
            expect(f.port.removal.worktrees().find((lane) => lane.path === f.lane)?.lockReason).toBe(
                AUTHOR_LOCK_REASON
            );
            expect(readCleanupRecords(f.root)).toEqual([]);
        } finally {
            f.dispose();
        }
    });

    it('refuses an absent lane reached through a symlinked parent under .agents/worktrees', () => {
        const f = fixture();
        const outsideParent = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-cleanup-link-parent-')));
        try {
            const realChild = join(outsideParent, 'author');
            const linkedParent = join(f.root, '.agents/worktrees/linked');
            const aliasedLane = join(linkedParent, 'author');
            symlinkSync(outsideParent, linkedParent, 'dir');
            f.git(['worktree', 'add', '-b', 'fix/linked', realChild]);
            f.git(['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, realChild]);
            rmSync(realChild, { recursive: true });
            const baseWorktrees = f.port.removal.worktrees;
            const port: CleanupPort = {
                ...f.port,
                removal: {
                    ...f.port.removal,
                    worktrees: () =>
                        baseWorktrees().map((lane) =>
                            lane.path === realChild ? { ...lane, path: aliasedLane } : lane
                        ),
                },
            };

            const outcomes = cleanupLanes(port);

            expect(outcomes.find((item) => item.lane === aliasedLane)).toBeUndefined();
            expect(baseWorktrees().find((lane) => lane.path === realChild)?.lockReason).toBe(AUTHOR_LOCK_REASON);
        } finally {
            f.dispose();
            rmSync(outsideParent, { recursive: true, force: true });
        }
    });

    it('never treats a plain folder recreated after queueing an absent lane as the same lane or trips the circuit', () => {
        const f = fixture();
        try {
            rmSync(f.lane, { recursive: true });
            cleanupLanes(f.port, undefined, true);
            mkdirSync(f.lane);
            writeFileSync(join(f.lane, 'notes.txt'), 'new work');

            const first = cleanupLanes(f.port);

            expect(first.some((item) => item.reason.includes('replaced a previous cleanup identity'))).toBe(true);
            expect(first.some((item) => item.reason.includes('old bookkeeping authority retired'))).toBe(true);
            expect(readFileSync(join(f.lane, 'notes.txt'), 'utf8')).toBe('new work');

            f.advance();
            const second = cleanupLanes(f.port);

            expect(second.find((item) => item.lane === f.lane && item.reason.includes('missing .git'))).toMatchObject({
                status: 'protected',
                reason: 'worktree folder is missing .git',
            });
            expect(existsSync(join(cleanupDirectory(f.root), 'inspection-backoff.json'))).toBe(false);
            expect(readFileSync(join(f.lane, 'notes.txt'), 'utf8')).toBe('new work');
        } finally {
            f.dispose();
        }
    });

    it('requires fresh proof after an absent lane is replaced by a real worktree at the same path and head', () => {
        const f = fixture();
        try {
            rmSync(f.lane, { recursive: true });
            cleanupLanes(f.port, undefined, true);
            f.git(['worktree', 'unlock', f.lane]);
            f.git(['worktree', 'remove', f.lane]);
            f.git(['worktree', 'add', f.lane, 'fix/fixture']);

            const first = cleanupLanes(f.port);

            expect(first.some((item) => item.reason.includes('replaced a previous cleanup identity'))).toBe(true);
            expect(existsSync(f.lane)).toBe(true);

            f.advance();
            const second = cleanupLanes(f.port);

            expect(second.some((item) => item.status === 'removed' && item.lane === f.lane)).toBe(true);
            expect(existsSync(f.lane)).toBe(false);
        } finally {
            f.dispose();
        }
    });

    it('detects a replaced administration directory even when the new worktree folder is also deleted', () => {
        const f = fixture();
        try {
            rmSync(f.lane, { recursive: true });
            cleanupLanes(f.port, undefined, true);
            f.git(['worktree', 'unlock', f.lane]);
            f.git(['worktree', 'remove', f.lane]);
            f.git(['worktree', 'add', f.lane, 'fix/fixture']);
            f.git(['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, f.lane]);
            rmSync(f.lane, { recursive: true });

            const first = cleanupLanes(f.port);

            expect(first.some((item) => item.reason.includes('replaced a previous cleanup identity'))).toBe(true);
            expect(f.port.removal.worktrees().some((lane) => lane.path === f.lane)).toBe(true);

            f.advance();
            const second = cleanupLanes(f.port);

            expect(second.some((item) => item.status === 'removed' && item.lane === f.lane)).toBe(true);
            expect(f.port.removal.worktrees().some((lane) => lane.path === f.lane)).toBe(false);
        } finally {
            f.dispose();
        }
    });

    it('refuses mid-removal when a folder is recreated right after unlock before remove', () => {
        const f = fixture();
        try {
            rmSync(f.lane, { recursive: true });
            const unlock = f.port.removal.unlock;
            f.port.removal.unlock = (path) => {
                unlock(path);
                mkdirSync(path);
                writeFileSync(join(path, 'late.txt'), 'keep');
            };

            const [outcome] = cleanupLanes(f.port);

            expect(outcome).toMatchObject({
                lane: f.lane,
                status: 'protected',
                reason: 'worktree folder is missing .git',
            });
            expect(existsSync(join(cleanupDirectory(f.root), 'inspection-backoff.json'))).toBe(false);
            expect(f.port.removal.worktrees().find((lane) => lane.path === f.lane)?.locked).toBe(false);
            expect(readFileSync(join(f.lane, 'late.txt'), 'utf8')).toBe('keep');
        } finally {
            f.dispose();
        }
    });

    it('treats a queued present lane whose folder is later deleted as a replaced identity before retiring it', () => {
        const f = fixture();
        try {
            cleanupLanes(f.port, undefined, true);
            rmSync(f.lane, { recursive: true });

            const first = cleanupLanes(f.port);

            expect(first.some((item) => item.reason.includes('replaced a previous cleanup identity'))).toBe(true);
            expect(f.port.removal.worktrees().some((lane) => lane.path === f.lane)).toBe(true);

            f.advance();
            const second = cleanupLanes(f.port);

            expect(second.some((item) => item.status === 'removed' && item.lane === f.lane)).toBe(true);
            expect(f.port.removal.worktrees().some((lane) => lane.path === f.lane)).toBe(false);
        } finally {
            f.dispose();
        }
    });

    it('preserves the author lock when native removal fails after unlock on an absent lane', () => {
        const f = fixture();
        try {
            rmSync(f.lane, { recursive: true });
            f.port.removal.remove = () => {
                throw new Error('native removal refused');
            };

            const [outcome] = cleanupLanes(f.port);

            expect(outcome).toMatchObject({ lane: f.lane, status: 'pending' });
            expect(f.port.removal.worktrees().find((lane) => lane.path === f.lane)?.lockReason).toBe(
                AUTHOR_LOCK_REASON
            );
        } finally {
            f.dispose();
        }
    });

    it('preserves the original LaneSafetyRefusal if administrationDirectory fails during restoreAuthorLock', () => {
        const f = fixture();
        try {
            rmSync(f.lane, { recursive: true });
            const baseAdminDir = f.port.removal.administrationDirectory;
            let lookups = 0;
            f.port.removal.administrationDirectory = (path) => {
                lookups += 1;
                if (lookups >= 5) {
                    throw new Error('admin lookup vanished after unlock');
                }
                return baseAdminDir!(path);
            };
            f.port.removal.remove = () => {
                throw new LaneSafetyRefusal('late safety refusal');
            };

            const [outcome] = cleanupLanes(f.port);

            expect(outcome).toMatchObject({
                lane: f.lane,
                status: 'protected',
                reason: 'late safety refusal',
            });
            expect(lookups).toBeGreaterThanOrEqual(5);
            expect(f.port.removal.worktrees().find((lane) => lane.path === f.lane)?.locked).toBe(false);
            expect(existsSync(join(cleanupDirectory(f.root), 'inspection-backoff.json'))).toBe(false);
        } finally {
            f.dispose();
        }
    });

    it('preserves the original LaneSafetyRefusal if .agents/worktrees becomes a regular file during remove', () => {
        const f = fixture();
        try {
            rmSync(f.lane, { recursive: true });
            const parent = join(f.root, '.agents/worktrees');
            f.port.removal.remove = () => {
                rmSync(parent, { recursive: true });
                writeFileSync(parent, 'not a directory');
                throw new LaneSafetyRefusal('late safety refusal');
            };

            const [outcome] = cleanupLanes(f.port);

            expect(outcome).toMatchObject({
                lane: f.lane,
                status: 'protected',
                reason: 'late safety refusal',
            });
            expect(existsSync(join(cleanupDirectory(f.root), 'inspection-backoff.json'))).toBe(false);
        } finally {
            f.dispose();
        }
    });

    it('retires an absent lane even when an unrelated admin entry points to a dangling symlink', () => {
        const f = fixture();
        try {
            const staleAdmin = join(f.root, '.git/worktrees/dangling-other');
            const danglingLink = join(f.root, 'gone-target');
            symlinkSync(join(f.root, 'never-existed'), danglingLink);
            mkdirSync(staleAdmin, { recursive: true });
            writeFileSync(join(staleAdmin, 'gitdir'), `${join(danglingLink, '.git')}\n`);
            rmSync(f.lane, { recursive: true });

            const [outcome] = cleanupLanes(f.port);

            expect(outcome).toMatchObject({ lane: f.lane, status: 'removed' });
            expect(f.port.removal.worktrees().some((lane) => lane.path === f.lane)).toBe(false);
            expect(existsSync(staleAdmin)).toBe(true);
        } finally {
            f.dispose();
        }
    });

    it.each([
        ['dangling .git symlink', 'worktree .git must not be a symlink'],
        ['fake gitdir pointing to primary', 'worktree .git does not point to a registered administration directory'],
        ['empty .git file', 'worktree .git has invalid gitfile format'],
        ['nested git init directory', 'worktree .git is not a linked worktree file'],
    ])(
        'refuses a recreated folder containing %s without tripping the circuit or deleting it',
        (kind, expectedReason) => {
            const f = fixture();
            try {
                rmSync(f.lane, { recursive: true });
                cleanupLanes(f.port, undefined, true);
                mkdirSync(f.lane);
                writeFileSync(join(f.lane, 'keep.txt'), 'preserve');
                if (kind === 'dangling .git symlink') {
                    symlinkSync(join(f.root, 'missing-dotgit-target'), join(f.lane, '.git'));
                } else if (kind === 'fake gitdir pointing to primary') {
                    writeFileSync(join(f.lane, '.git'), `gitdir: ${join(f.root, '.git')}\n`);
                } else if (kind === 'empty .git file') {
                    writeFileSync(join(f.lane, '.git'), '');
                } else if (kind === 'nested git init directory') {
                    execFileSync('git', ['-C', f.lane, 'init', '-b', 'main'], { env: githubAuthorizationGitEnv() });
                }

                const first = cleanupLanes(f.port);
                expect(first.some((item) => item.reason.includes('replaced a previous cleanup identity'))).toBe(true);

                f.advance();
                const second = cleanupLanes(f.port);
                expect(second.find((item) => item.lane === f.lane && item.reason === expectedReason)).toMatchObject({
                    status: 'protected',
                    reason: expectedReason,
                });
                expect(existsSync(join(cleanupDirectory(f.root), 'inspection-backoff.json'))).toBe(false);
                expect(readFileSync(join(f.lane, 'keep.txt'), 'utf8')).toBe('preserve');
            } finally {
                f.dispose();
            }
        }
    );

    it('refuses bookkeeping completion when the parent directory is replaced by a dangling symlink', () => {
        const f = fixture();
        try {
            rmSync(f.lane, { recursive: true });
            cleanupLanes(f.port, undefined, true);
            const parent = join(f.root, '.agents/worktrees');
            rmSync(parent, { recursive: true });
            symlinkSync(join(f.root, 'missing-parent-target'), parent, 'dir');
            f.port.removal.worktrees = () => [
                {
                    path: f.root,
                    head: f.head,
                    branch: 'main',
                    bare: false,
                    detached: false,
                    locked: false,
                    prunable: false,
                },
            ];

            const [outcome] = cleanupLanes(f.port);

            expect(outcome).toMatchObject({
                lane: f.lane,
                status: 'protected',
                reason: 'queued worktree removal path is not canonical within managed roots',
            });
            expect(existsSync(join(cleanupDirectory(f.root), 'inspection-backoff.json'))).toBe(false);
        } finally {
            f.dispose();
        }
    });

    it('refuses bookkeeping completion when a parent ancestor is replaced by a regular file', () => {
        const f = fixture();
        try {
            const nested = join(f.root, '.agents/worktrees/group/author');
            mkdirSync(join(nested, '..'), { recursive: true });
            f.git(['worktree', 'add', '-b', 'fix/nested', nested]);
            f.git(['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, nested]);
            rmSync(nested, { recursive: true });
            cleanupLanes(f.port, undefined, true);
            const worktreesRoot = join(f.root, '.agents/worktrees');
            rmSync(worktreesRoot, { recursive: true });
            writeFileSync(worktreesRoot, 'not a directory');
            f.port.removal.worktrees = () => [
                {
                    path: f.root,
                    head: f.head,
                    branch: 'main',
                    bare: false,
                    detached: false,
                    locked: false,
                    prunable: false,
                },
            ];

            const outcomes = cleanupLanes(f.port);

            expect(outcomes.find((item) => item.lane === nested)).toMatchObject({
                lane: nested,
                status: 'protected',
                reason: 'queued worktree removal path is not canonical within managed roots',
            });
            expect(existsSync(join(cleanupDirectory(f.root), 'inspection-backoff.json'))).toBe(false);
        } finally {
            f.dispose();
        }
    });

    it('retires only the absent lane when a sibling shares its basename, checking only its own admin dir', () => {
        const f = fixture();
        try {
            const sibling = join(f.root, 'elsewhere/author');
            f.git(['worktree', 'unlock', f.lane]);
            f.git(['worktree', 'remove', f.lane]);
            mkdirSync(join(sibling, '..'), { recursive: true });
            f.git(['worktree', 'add', '-b', 'fix/sibling', sibling]);
            f.git(['worktree', 'add', f.lane, 'fix/fixture']);
            f.git(['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, f.lane]);
            rmSync(f.lane, { recursive: true });
            expect(readFileSync(join(f.root, '.git/worktrees/author/gitdir'), 'utf8').trim()).toBe(
                join(sibling, '.git')
            );
            expect(readFileSync(join(f.root, '.git/worktrees/author1/gitdir'), 'utf8').trim()).toBe(
                join(f.lane, '.git')
            );

            writeFileSync(join(f.root, '.git/worktrees/author/MERGE_HEAD'), `${f.head}\n`);
            writeFileSync(join(f.root, '.git/worktrees/author1/MERGE_HEAD'), `${f.head}\n`);
            const blocked = cleanupLanes(f.port);
            expect(blocked.find((item) => item.lane === f.lane)).toMatchObject({
                status: 'protected',
                reason: 'worktree has an active merge',
            });

            rmSync(join(f.root, '.git/worktrees/author1/MERGE_HEAD'));
            f.advance();
            const retired = cleanupLanes(f.port);
            expect(retired.find((item) => item.lane === f.lane)).toMatchObject({ status: 'removed' });
            expect(f.port.removal.worktrees().some((lane) => lane.path === f.lane)).toBe(false);
            expect(f.port.removal.worktrees().some((lane) => lane.path === sibling)).toBe(true);
            expect(existsSync(join(sibling, 'tracked'))).toBe(true);
        } finally {
            f.dispose();
        }
    });

    it.each(['neither', 'both'])(
        'rejects a malformed cleanup record having %s directory and administration',
        (kind) => {
            const f = fixture();
            try {
                const directory = cleanupDirectory(f.root);
                const baseIdentity = {
                    path: f.lane,
                    head: f.head,
                    branch: 'fix/fixture',
                    detached: false,
                };
                const stat = { dev: 1, ino: 2, birthtimeMs: 3 };
                let identity: Record<string, unknown> = baseIdentity;
                if (kind === 'both') {
                    identity = {
                        ...baseIdentity,
                        directory: stat,
                        administration: { path: join(f.root, '.git/worktrees/author'), directory: stat },
                    };
                }
                const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
                writeFileSync(
                    join(directory, `${key}.json`),
                    JSON.stringify({
                        version: 1,
                        repository: 'jcosta33/sourdaw',
                        primaryRoot: f.root,
                        identity,
                        status: 'pending',
                        attempts: 0,
                        nextAttemptAt: 0,
                        reason: 'malformed',
                    })
                );

                expect(() => readCleanupRecords(f.root)).toThrow('cleanup record identity is invalid');
            } finally {
                f.dispose();
            }
        }
    );
});

describe('complete lane activity proof', () => {
    const uid = process.getuid?.() ?? 0;
    const catalog = `p${process.pid}\0\nfcwd\0tDIR\0n/repo\0\n`;

    describe.skipIf(process.platform === 'darwin')(
        'non-Darwin retries a census made inconclusive by host churn',
        () => {
            const live = `${process.pid} ${uid} S\n${process.ppid} ${uid} S`;
            const self = catalog;
            const parent = `p${process.ppid}\0\nfcwd\0tDIR\0n/repo\0\n`;
            const held = `${self}f7\0tREG\0n/repo/lane/held\0\n`;
            const replay = (
                catalogs: string[],
                processes: (sample: number) => string = () => live,
                targeted: ShellRunner['capture'] = () => '',
                identities: (sample: number) => string = processes
            ) => {
                let lsofCalls = 0;
                let psCalls = 0;
                let identityCalls = 0;
                const selections: string[] = [];
                const psArgs: string[][] = [];
                const shell = {
                    capture: (command: string, args: string[], options?: Parameters<ShellRunner['capture']>[2]) => {
                        if (command === 'ps') {
                            psArgs.push(args);
                            if (args[1]?.includes('lstart=')) {
                                return identities(identityCalls++)
                                    .split('\n')
                                    .map((line) => `${line} Sat Jan  1 00:00:00 2000`)
                                    .join('\n');
                            }
                            return processes(psCalls++);
                        }
                        if (args.includes('-p')) {
                            selections.push(args[args.indexOf('-p') + 1] ?? '');
                            return targeted(command, args, options);
                        }
                        return catalogs[lsofCalls++ % catalogs.length] ?? '';
                    },
                };
                return { shell, lsofCalls: () => lsofCalls, selections: () => selections, psArgs: () => psArgs };
            };

            it('returns the first conclusive absence after an attempt omitted a live process', () => {
                const census = replay([self, `${self}${parent}`]);
                expect(laneIsActive('/repo/lane', census.shell)).toBe(false);
                expect(census.lsofCalls()).toBe(2);
            });
            it('returns a lane reference observed by a later attempt', () => {
                const census = replay([self, held]);
                expect(laneIsActive('/repo/lane', census.shell)).toBe(true);
                expect(census.lsofCalls()).toBe(2);
            });
            it('vetoes on a lane reference in an incomplete first catalog without retrying', () => {
                const census = replay([`${held}f8\0nmissing-type\0\n`, `${self}${parent}`]);
                expect(laneIsActive('/repo/lane', census.shell)).toBe(true);
                expect(census.lsofCalls()).toBe(1);
            });
            it('never merges attempts whose union would cover every live process', () => {
                const census = replay([self, parent]);
                expect(() => laneIsActive('/repo/lane', census.shell)).toThrow(
                    /^open-file inspection omitted a live process$/
                );
                expect(census.lsofCalls()).toBe(CENSUS_ATTEMPTS);
            });
            it('throws the incomplete-catalog refusal unchanged after the bound', () => {
                const census = replay(['p1']);
                expect(() => laneIsActive('/repo/lane', census.shell)).toThrow(/^open-file inspection was incomplete$/);
                expect(census.lsofCalls()).toBe(CENSUS_ATTEMPTS);
            });
            it('throws the uncovered-successor refusal unchanged after the bound', () => {
                const gone = spawnSync(process.execPath, ['-e', '']).pid;
                const withGone = `${process.pid} ${uid} S\n${gone} ${uid} S`;
                const census = replay(
                    [self],
                    (sample) => (process.platform === 'darwin' || sample % 3 !== 2 ? withGone : live),
                    undefined,
                    () => live
                );
                expect(() => laneIsActive('/repo/lane', census.shell)).toThrow(
                    /^open-file inspection has an uncovered successor process$/
                );
                expect(census.lsofCalls()).toBe(CENSUS_ATTEMPTS * (process.platform === 'darwin' ? 2 : 1));
            });
            it('does not retry an unreadable process sample', () => {
                const census = replay([self], () => 'unreadable');
                expect(() => laneIsActive('/repo/lane', census.shell)).toThrow(
                    /^open-file process inspection was incomplete$/
                );
                expect(census.lsofCalls()).toBe(0);
            });
            it('queries ps with pid, uid, and stat columns', () => {
                const census = replay([self], () => `${process.pid} ${uid} S`);
                expect(laneIsActive('/repo/lane', census.shell)).toBe(false);
                expect(census.psArgs()).toEqual([
                    ['-axo', 'pid=,uid=,stat='],
                    ['-axo', 'pid=,uid=,stat='],
                ]);
            });
            it.each(['Z', 'Z+'])(
                'treats a defunct (%s) omitted process as exited even while kill(0) succeeds',
                (stat) => {
                    const defunct = `${process.pid} ${uid} S\n${process.ppid} ${uid} ${stat}`;
                    const census = replay([self], () => defunct);
                    expect(laneIsActive('/repo/lane', census.shell)).toBe(false);
                    expect(census.lsofCalls()).toBe(process.platform === 'darwin' ? 2 : 1);
                    expect(census.selections()).toEqual([]);
                }
            );
            it.each(['S', 'R', 'T', 'D', '?', '?+'])('still refuses a live (%s) omitted process', (stat) => {
                const running = `${process.pid} ${uid} S\n${process.ppid} ${uid} ${stat}`;
                const census = replay([self], () => running);
                expect(() => laneIsActive('/repo/lane', census.shell)).toThrow(
                    /^open-file inspection omitted a live process$/
                );
                expect(census.lsofCalls()).toBe(CENSUS_ATTEMPTS);
            });
            it('ignores a foreign-user process with transient ?+ stat', () => {
                const sample = `${process.pid} ${uid} S\n99999 ${uid + 1} ?+`;
                const census = replay([self], () => sample);
                expect(laneIsActive('/repo/lane', census.shell)).toBe(false);
                expect(census.lsofCalls()).toBe(1);
            });
            it('resamples successors when a live process becomes defunct between before and after', () => {
                const gone = spawnSync(process.execPath, ['-e', '']).pid;
                const before = `${process.pid} ${uid} S\n${gone} ${uid} S`;
                const after = `${process.pid} ${uid} S\n${gone} ${uid} Z`;
                const census = replay(
                    [self],
                    (sample) => {
                        const phase = sample % (process.platform === 'darwin' ? 2 : 3);
                        if (phase === 0) {
                            return before;
                        }
                        if (phase === 1) {
                            return after;
                        }
                        return live;
                    },
                    undefined,
                    () => live
                );
                expect(() => laneIsActive('/repo/lane', census.shell)).toThrow(
                    /^open-file inspection has an uncovered successor process$/
                );
                expect(census.selections()[0]).toBe(String(process.ppid));
            });
            it('treats a PID defunct in before and recycled to live in after as live', () => {
                const before = `${process.pid} ${uid} S\n${process.ppid} ${uid} Z`;
                const after = `${process.pid} ${uid} S\n${process.ppid} ${uid} S`;
                const census = replay(
                    [self],
                    (sample) => (sample === 0 ? before : after),
                    () => parent
                );
                expect(laneIsActive('/repo/lane', census.shell)).toBe(false);
                expect(census.lsofCalls()).toBe(1);
                expect(census.selections()).toEqual([String(process.ppid)]);
            });
            it.each([
                { name: 'missing stat column', output: `${process.pid} ${uid}` },
                { name: 'invalid stat token', output: `${process.pid} ${uid} 123` },
                { name: 'defunct supervisor pid', output: `${process.pid} ${uid} Z` },
            ])('fails closed without invoking lsof when ps output has $name', ({ output }) => {
                const census = replay([self], () => output);
                expect(() => laneIsActive('/repo/lane', census.shell)).toThrow(
                    /^open-file process inspection was incomplete$/
                );
                expect(census.lsofCalls()).toBe(0);
            });
            describe('inspects the processes the full catalog omitted', () => {
                const alone = `${process.pid} ${uid} S`;
                const newborn = (sample: number) => (sample % 2 === 0 ? alone : live);
                const laneCwd = `p${process.ppid}\0\nfcwd\0tDIR\0n/repo/lane\0\n`;
                const answer = (output: string) => () => output;
                // launchd adopts and reaps the orphan, so it is gone as soon as it dies.
                const startOrphan = () => {
                    const pid = Number(
                        execFileSync('/bin/sh', ['-c', 'sleep 300 >/dev/null 2>&1 & echo $!'], {
                            encoding: 'utf8',
                        }).trim()
                    );
                    let stopped = false;
                    const stop = () => {
                        if (stopped) {
                            return;
                        }
                        stopped = true;
                        process.kill(pid, 'SIGKILL');
                        const pause = new Int32Array(new SharedArrayBuffer(4));
                        for (let wait = 0; wait < 500; wait++) {
                            try {
                                process.kill(pid, 0);
                            } catch (error) {
                                if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
                                    return;
                                }
                                throw error;
                            }
                            Atomics.wait(pause, 0, 0, 10);
                        }
                        throw new Error(`orphan ${pid} outlived SIGKILL`);
                    };
                    return { pid, stop };
                };

                it.each([
                    { name: 'a newborn', processes: newborn },
                    { name: 'an earlier process', processes: () => live },
                ])(
                    'returns absence when the direct catalog shows $name holding nothing in the lane',
                    ({ processes }) => {
                        const census = replay([self], processes, answer(parent));
                        expect(laneIsActive('/repo/lane', census.shell)).toBe(false);
                        expect(census.lsofCalls()).toBe(1);
                        expect(census.selections()).toEqual([String(process.ppid)]);
                    }
                );
                it('selects the omitted processes with an lsof call that tolerates an unmatched selection', () => {
                    const calls: Array<{ args: string[]; options: unknown }> = [];
                    const census = replay([self], newborn, (_command, args, options) => {
                        calls.push({ args, options });
                        return parent;
                    });
                    expect(laneIsActive('/repo/lane', census.shell)).toBe(false);
                    expect(calls).toEqual([
                        {
                            args: ['-nP', '-a', '-p', String(process.ppid), '-F0pftn'],
                            options: { preserveStdout: true, unmatchedProcesses: 'allowed' },
                        },
                    ]);
                });
                it('reports a lane reference held by a process only the direct catalog observed', () => {
                    const census = replay([self], newborn, answer(laneCwd));
                    expect(laneIsActive('/repo/lane', census.shell)).toBe(true);
                    expect(census.lsofCalls()).toBe(1);
                });
                it.each([
                    {
                        name: 'omits a live process',
                        output: self,
                        reason: /^open-file inspection omitted a live process$/,
                    },
                    {
                        name: 'is empty while the process lives',
                        output: '',
                        reason: /^open-file inspection omitted a live process$/,
                    },
                    { name: 'is incomplete', output: 'p1', reason: /^open-file inspection was incomplete$/ },
                ])('refuses after the bound when the direct catalog $name', ({ output, reason }) => {
                    const census = replay([self], newborn, answer(output));
                    expect(() => laneIsActive('/repo/lane', census.shell)).toThrow(reason);
                    expect(census.lsofCalls()).toBe(CENSUS_ATTEMPTS);
                    expect(census.selections()).toHaveLength(CENSUS_ATTEMPTS);
                });
                it('inspects a live successor of a missed process instead of refusing it', () => {
                    const gone = spawnSync(process.execPath, ['-e', '']).pid;
                    const withGone = `${process.pid} ${uid} S\n${gone} ${uid} S`;
                    const census = replay(
                        [self],
                        (sample) => (sample === 2 ? live : withGone),
                        answer(parent),
                        () => live
                    );
                    expect(laneIsActive('/repo/lane', census.shell)).toBe(false);
                    expect(census.selections()).toEqual([String(process.ppid)]);
                });
                it('treats an omitted process that exits before the direct catalog as missed', () => {
                    const orphan = startOrphan();
                    try {
                        const omitted = `${process.pid} ${uid} S\n${orphan.pid} ${uid} S`;
                        const census = replay(
                            [self],
                            (sample) => [alone, omitted][sample] ?? alone,
                            () => {
                                orphan.stop();
                                return '';
                            },
                            () => alone
                        );
                        expect(laneIsActive('/repo/lane', census.shell)).toBe(false);
                        expect(census.lsofCalls()).toBe(process.platform === 'darwin' ? 2 : 1);
                        expect(census.selections()).toEqual([String(orphan.pid)]);
                    } finally {
                        orphan.stop();
                    }
                });
                it('resamples successors after an omitted process exits before the direct catalog', () => {
                    const orphan = startOrphan();
                    try {
                        const omitted = `${process.pid} ${uid} S\n${orphan.pid} ${uid} S`;
                        const census = replay(
                            [self],
                            (sample) => [alone, omitted, live][sample % (process.platform === 'darwin' ? 2 : 3)] ?? '',
                            () => {
                                orphan.stop();
                                return '';
                            },
                            () => live
                        );
                        expect(() => laneIsActive('/repo/lane', census.shell)).toThrow(
                            /^open-file inspection has an uncovered successor process$/
                        );
                        expect(census.selections()[1]).toBe(String(process.ppid));
                    } finally {
                        orphan.stop();
                    }
                });
            });
        }
    );
});

describe('Darwin cohort lane activity proof', () => {
    const uid = process.getuid?.() ?? 0;
    const oldBirth = 'Sat Jan  1 00:00:00 2000';
    const newBirth = 'Sun Jan  2 00:00:00 2000';
    const catalog = `p${process.pid}\0\nfcwd\0tDIR\0n/repo\0\n`;
    const entry = (pid: number, path = '/repo') => `p${pid}\0\nfcwd\0tDIR\0n${path}\0\n`;
    const identityRowFor = (user: number, pid: number, stat = 'S', birth = oldBirth) =>
        `${pid} ${user} ${stat} ${birth}`;
    const identityRow = (pid: number, stat = 'S', birth = oldBirth) => identityRowFor(uid, pid, stat, birth);
    const processRow = (pid: number, stat = 'S') => `${pid} ${uid} ${stat}`;

    function withDarwinPlatform<Result>(run: () => Result): Result {
        const platform = Object.getOwnPropertyDescriptor(process, 'platform');
        Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
        try {
            return run();
        } finally {
            if (platform !== undefined) {
                Object.defineProperty(process, 'platform', platform);
            }
        }
    }

    async function withDarwinPlatformAsync<Result>(run: () => Promise<Result>): Promise<Result> {
        const platform = Object.getOwnPropertyDescriptor(process, 'platform');
        Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
        try {
            return await run();
        } finally {
            if (platform !== undefined) {
                Object.defineProperty(process, 'platform', platform);
            }
        }
    }

    function reapedPid(): number {
        const pid = spawnSync(process.execPath, ['-e', '']).pid;
        if (!Number.isSafeInteger(pid) || pid <= 0) {
            throw new Error('reaped process inspection was incomplete');
        }
        try {
            process.kill(pid, 0);
        } catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
                return pid;
            }
            throw error;
        }
        throw new Error(`reaped process ${pid} still exists`);
    }

    async function startLiveChild() {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        const exited = once(child, 'exit');
        await once(child, 'spawn');
        const pid = child.pid;
        if (pid === undefined) {
            throw new Error('live child did not start');
        }
        return {
            pid,
            stop: async () => {
                if (child.exitCode === null && child.signalCode === null) {
                    child.kill('SIGKILL');
                }
                await exited;
            },
        };
    }

    function stopLiveChild(pid: number): void {
        try {
            process.kill(pid, 'SIGKILL');
        } catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) {
                throw error;
            }
        }
        const pause = new Int32Array(new SharedArrayBuffer(4));
        for (let waited = 0; waited < 500; waited++) {
            try {
                process.kill(pid, 0);
            } catch (error) {
                if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
                    return;
                }
                throw error;
            }
            Atomics.wait(pause, 0, 0, 10);
        }
    }

    function fixedClock(now: number) {
        const waits: number[] = [];
        return {
            clock: {
                now: () => now,
                wait: (milliseconds: number) => {
                    waits.push(milliseconds);
                },
            },
            waits,
        };
    }

    function advancingClock(now: number, onWait?: () => void) {
        let current = now;
        const waits: number[] = [];
        return {
            clock: {
                now: () => current,
                wait: (milliseconds: number) => {
                    waits.push(milliseconds);
                    current += milliseconds;
                    onWait?.();
                },
            },
            waits,
        };
    }

    function cohortShell(options: {
        identities: (sample: number, inspectorPid: number) => string;
        broad?: (call: number) => string;
        targeted?: ShellRunner['capture'];
    }) {
        let identitySamples = 0;
        let broadCalls = 0;
        let lsofCalls = 0;
        const selections: string[] = [];
        const targetedCalls: Array<{
            args: string[];
            options: Parameters<ShellRunner['capture']>[2];
        }> = [];
        const psArgs: string[][] = [];
        const capture: ShellRunner['capture'] = (command, args, captureOptions) => {
            if (command === 'ps') {
                psArgs.push(args);
                const sample = identitySamples++;
                const inspectorPid = 910000 + sample;
                captureOptions?.onInspectorPid?.(inspectorPid);
                return options.identities(sample, inspectorPid);
            }
            lsofCalls += 1;
            if (args.includes('-p')) {
                const selected = args[args.indexOf('-p') + 1] ?? '';
                selections.push(selected);
                targetedCalls.push({ args: [...args], options: captureOptions });
                return options.targeted?.(command, args, captureOptions) ?? '';
            }
            const call = broadCalls++;
            return options.broad?.(call) ?? catalog;
        };
        return {
            shell: { capture },
            lsofCalls: () => lsofCalls,
            broadCalls: () => broadCalls,
            selections: () => selections,
            targetedCalls: () => targetedCalls,
            psArgs: () => psArgs,
            identitySamples: () => identitySamples,
        };
    }

    function platformShell(lsof: string): Pick<ShellRunner, 'capture'> {
        return {
            capture: (command, args) => {
                if (command === 'ps') {
                    return args[1]?.includes('lstart=') ? identityRow(process.pid) : processRow(process.pid);
                }
                return lsof;
            },
        };
    }

    it('vetoes a target reference in an incomplete broad catalog', () => {
        withDarwinPlatform(() => {
            const partial = `p${process.pid}\0\nfcwd\0tDIR\0n/repo/lane/held\0\nf8\0nmissing-type\0\n`;
            expect(laneIsActive('/repo/lane', platformShell(partial))).toBe(true);
        });
    });

    it('refuses truncated, refusing, and incomplete catalogs and admits a revoked non-cwd descriptor', () => {
        withDarwinPlatform(() => {
            expect(() => laneIsActive('/repo/lane', platformShell('p1'))).toThrow('incomplete');
            expect(() =>
                laneIsActive('/repo/lane', platformShell(`p${process.pid}\0\nfcwd\0tDIR\0nPermission denied\0\n`))
            ).toThrow('incomplete');
            expect(() =>
                laneIsActive('/repo/lane', platformShell(`p${process.pid}\0\nf7\0tREG\0nPermission denied\0\n`))
            ).toThrow('incomplete');
            expect(() => laneIsActive('/repo/lane', platformShell(`p${process.pid}\0\nf8\0nmissing-type\0\n`))).toThrow(
                'incomplete'
            );
            expect(laneIsActive('/repo/lane', platformShell(`p${process.pid}\0\nf7\0tREG\0n(revoked)\0\n`))).toBe(
                false
            );
            expect(() =>
                laneIsActive('/repo/lane', {
                    capture: () => {
                        throw new Error('permission denied');
                    },
                })
            ).toThrow('permission denied');
            expect(() =>
                laneIsActive('/repo/lane', {
                    capture: (command) => (command === 'ps' ? 'unreadable' : catalog),
                })
            ).toThrow('incomplete');
        });
    });

    it('admits a complete clean catalog and observes any open file referencing the lane', () => {
        withDarwinPlatform(() => {
            expect(laneIsActive('/repo/lane', platformShell(catalog))).toBe(false);
            expect(laneIsActive('/repo/lane', platformShell(`${catalog}f7\0tREG\0n/repo/lane/held\0\n`))).toBe(true);
        });
    });

    it('waits for the second after a same-second cohort birth before crediting it', () => {
        withDarwinPlatform(() => {
            const young = 900010;
            const clock = advancingClock(Date.parse('2000-01-01T00:00:00.900Z'));
            const rows = [identityRow(process.pid), identityRow(young)].join('\n');
            const census = cohortShell({
                identities: () => rows,
                broad: () => `${catalog}${entry(young)}`,
            });
            expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(false);
            expect(clock.waits).toEqual([100]);
            expect(census.broadCalls()).toBe(1);
            expect(census.lsofCalls()).toBe(1);
            expect(census.selections()).toEqual([]);
            expect(census.identitySamples()).toBe(2);
        });
    });

    it('refuses same-second identities when the clock cannot advance and never scans to credit them', () => {
        withDarwinPlatform(() => {
            const clock = fixedClock(Date.parse('2000-01-01T00:00:00.900Z'));
            const census = cohortShell({
                identities: () => identityRow(process.pid),
                broad: () => catalog,
            });
            expect(() => laneIsActive('/repo/lane', census.shell, clock.clock)).toThrow(
                /^open-file inspection has an uncovered successor process$/
            );
            expect(clock.waits).toEqual(Array.from({ length: CENSUS_ATTEMPTS }, () => 100));
            expect(census.broadCalls()).toBe(0);
            expect(census.lsofCalls()).toBe(0);
            expect(census.identitySamples()).toBe(CENSUS_ATTEMPTS);
        });
    });

    it('refuses a cohort whose credit wait would exceed the bound without scanning', () => {
        withDarwinPlatform(() => {
            const future = 900011;
            const futureBirth = 'Sat Jan  1 00:00:02 2000';
            const clock = fixedClock(Date.parse('2000-01-01T00:00:00.000Z'));
            const census = cohortShell({
                identities: () => [identityRow(process.pid), identityRow(future, 'S', futureBirth)].join('\n'),
                broad: () => `${catalog}${entry(future)}`,
            });
            expect(() => laneIsActive('/repo/lane', census.shell, clock.clock)).toThrow(
                /^open-file inspection has an uncovered successor process$/
            );
            expect(clock.waits).toEqual([]);
            expect(census.broadCalls()).toBe(0);
            expect(census.lsofCalls()).toBe(0);
            expect(census.identitySamples()).toBe(CENSUS_ATTEMPTS);
        });
    });

    it.each([
        { name: 'invalid calendar', rows: (pid: number) => identityRow(pid, 'S', 'Sat Feb 30 00:00:00 2000') },
        { name: 'unreadable output', rows: () => 'unreadable' },
        { name: 'missing supervisor', rows: () => identityRow(900101) },
        { name: 'defunct supervisor', rows: (pid: number) => identityRow(pid, 'Z') },
        {
            name: 'malformed foreign row',
            rows: (pid: number) => `${identityRow(pid)}\n${identityRowFor(uid + 1, 900103, 'S', 'not-a-birth')}`,
        },
    ])('retries an identity sample with $name and refuses without scanning', ({ rows }) => {
        withDarwinPlatform(() => {
            const clock = fixedClock(Date.parse('2000-01-02T00:00:00.000Z'));
            const census = cohortShell({
                identities: () => rows(process.pid),
                broad: () => catalog,
            });
            expect(() => laneIsActive('/repo/lane', census.shell, clock.clock)).toThrow(
                /^open-file process inspection was incomplete$/
            );
            expect(census.lsofCalls()).toBe(0);
            expect(census.identitySamples()).toBe(CENSUS_ATTEMPTS);
        });
    });

    it('ignores a defunct entry born in the current second and a foreign-user process', () => {
        withDarwinPlatform(() => {
            const clock = fixedClock(Date.parse('2000-01-02T00:00:00.000Z'));
            const zombie = 900020;
            const foreign = 900021;
            const rows = [
                identityRow(process.pid),
                identityRow(zombie, 'Z', newBirth),
                `${foreign} ${uid + 1} S ${newBirth}`,
            ].join('\n');
            const census = cohortShell({ identities: () => rows });
            expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(false);
            expect(clock.waits).toEqual([]);
            expect(census.broadCalls()).toBe(1);
            expect(census.selections()).toEqual([]);
        });
    });

    it('retries an unreadable post-scan identity sample after complete catalogs', () => {
        withDarwinPlatform(() => {
            const clock = fixedClock(Date.parse('2000-01-02T00:00:00.000Z'));
            const census = cohortShell({
                identities: (sample) => (sample % 2 === 0 ? identityRow(process.pid) : 'unreadable'),
                broad: () => catalog,
            });
            expect(() => laneIsActive('/repo/lane', census.shell, clock.clock)).toThrow(
                /^open-file process inspection was incomplete$/
            );
            expect(census.broadCalls()).toBe(CENSUS_ATTEMPTS);
            expect(census.lsofCalls()).toBe(CENSUS_ATTEMPTS);
            expect(census.identitySamples()).toBe(CENSUS_ATTEMPTS * 2);
        });
    });

    it('keeps a live cohort member omitted from the post-broad same-user sample unresolved', async () => {
        await withDarwinPlatformAsync(async () => {
            const child = await startLiveChild();
            try {
                const clock = fixedClock(Date.parse('2000-01-02T00:00:00.000Z'));
                const withMember = [identityRow(process.pid), identityRow(child.pid)].join('\n');
                const census = cohortShell({
                    identities: (sample) => (sample === 0 ? withMember : identityRow(process.pid)),
                    broad: () => catalog,
                    targeted: () => entry(child.pid, '/repo/lane'),
                });
                expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(true);
                expect(census.broadCalls()).toBe(1);
                expect(census.lsofCalls()).toBe(2);
                expect(census.selections()).toEqual([String(child.pid)]);
            } finally {
                await child.stop();
            }
        });
    });

    it('stays inconclusive when a live unresolved member disappears from the post-targeted sample', async () => {
        await withDarwinPlatformAsync(async () => {
            const child = await startLiveChild();
            try {
                const clock = fixedClock(Date.parse('2000-01-02T00:00:00.000Z'));
                const withMember = [identityRow(process.pid), identityRow(child.pid)].join('\n');
                const census = cohortShell({
                    identities: (sample) => (sample % 3 === 2 ? identityRow(process.pid) : withMember),
                    broad: () => catalog,
                    targeted: () => entry(child.pid),
                });
                expect(() => laneIsActive('/repo/lane', census.shell, clock.clock)).toThrow(
                    /^open-file inspection has an uncovered successor process$/
                );
                expect(census.broadCalls()).toBe(CENSUS_ATTEMPTS);
                expect(census.lsofCalls()).toBe(CENSUS_ATTEMPTS * 2);
                expect(census.selections()).toEqual(Array.from({ length: CENSUS_ATTEMPTS }, () => String(child.pid)));
                expect(census.identitySamples()).toBe(CENSUS_ATTEMPTS * 3);
            } finally {
                await child.stop();
            }
        });
    });

    it('resolves a cohort member whose PID is replaced by a foreign-user occupant', async () => {
        await withDarwinPlatformAsync(async () => {
            const child = await startLiveChild();
            try {
                const clock = fixedClock(Date.parse('2000-01-03T00:00:00.000Z'));
                const withCohortMember = [identityRow(process.pid), identityRow(child.pid)].join('\n');
                const foreignReplacement = [
                    identityRow(process.pid),
                    identityRowFor(uid + 1, child.pid, 'S', newBirth),
                ].join('\n');
                const census = cohortShell({
                    identities: (sample) => (sample === 0 ? withCohortMember : foreignReplacement),
                    broad: () => catalog,
                    targeted: () => {
                        throw new Error('unexpected scoped inspection');
                    },
                });
                expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(false);
                expect(census.broadCalls()).toBe(1);
                expect(census.lsofCalls()).toBe(1);
                expect(census.selections()).toEqual([]);
            } finally {
                await child.stop();
            }
        });
    });

    it('keeps a same-birth foreign-user occupant unresolved and inspects the PID', async () => {
        await withDarwinPlatformAsync(async () => {
            const child = await startLiveChild();
            try {
                const clock = fixedClock(Date.parse('2000-01-03T00:00:00.000Z'));
                const withCohortMember = [identityRow(process.pid), identityRow(child.pid)].join('\n');
                const foreignSameBirth = [
                    identityRow(process.pid),
                    identityRowFor(uid + 1, child.pid, 'S', oldBirth),
                ].join('\n');
                const census = cohortShell({
                    identities: (sample) => (sample === 0 ? withCohortMember : foreignSameBirth),
                    broad: () => catalog,
                    targeted: () => entry(child.pid, '/repo/lane'),
                });
                expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(true);
                expect(census.broadCalls()).toBe(1);
                expect(census.lsofCalls()).toBe(2);
                expect(census.selections()).toEqual([String(child.pid)]);
            } finally {
                await child.stop();
            }
        });
    });

    it('proves inactivity when a clean targeted scan covers a live cohort member omitted by the broad catalog', () => {
        withDarwinPlatform(() => {
            const holder = 900090;
            const clock = fixedClock(Date.parse('2000-01-03T00:00:00.000Z'));
            const rows = [identityRow(process.pid), identityRow(holder)].join('\n');
            const census = cohortShell({
                identities: () => rows,
                broad: () => catalog,
                targeted: () => entry(holder),
            });
            expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(false);
            expect(census.broadCalls()).toBe(1);
            expect(census.lsofCalls()).toBe(2);
            expect(census.selections()).toEqual([String(holder)]);
            expect(census.identitySamples()).toBe(3);
        });
    });

    it('keeps a same-birth cohort member unresolved when the excluded inspector reuses its PID', () => {
        withDarwinPlatform(() => {
            const holder = 910001;
            const clock = fixedClock(Date.parse('2000-01-03T00:00:00.000Z'));
            const rows = [identityRow(process.pid), identityRow(holder)].join('\n');
            const census = cohortShell({
                identities: () => rows,
                broad: () => catalog,
                targeted: () => entry(holder),
            });
            expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(false);
            expect(census.broadCalls()).toBe(1);
            expect(census.lsofCalls()).toBe(2);
            expect(census.selections()).toEqual([String(holder)]);
            expect(census.identitySamples()).toBe(3);
        });
    });

    it('keeps a missing cohort member unresolved when its liveness probe fails with EPERM', () => {
        withDarwinPlatform(() => {
            const member = 900088;
            const clock = fixedClock(Date.parse('2000-01-03T00:00:00.000Z'));
            const originalKill = process.kill;
            const probe = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
                if (pid === member && signal === 0) {
                    throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
                }
                return originalKill.call(process, pid, signal);
            });
            try {
                const withMember = [identityRow(process.pid), identityRow(member)].join('\n');
                const census = cohortShell({
                    identities: (sample) => (sample % 3 === 0 ? withMember : identityRow(process.pid)),
                    broad: () => catalog,
                    targeted: () => '',
                });
                expect(() => laneIsActive('/repo/lane', census.shell, clock.clock)).toThrow(
                    /^open-file inspection has an uncovered successor process$/
                );
                expect(census.broadCalls()).toBe(CENSUS_ATTEMPTS);
                expect(census.lsofCalls()).toBe(CENSUS_ATTEMPTS * 2);
                expect(census.selections()).toEqual(Array.from({ length: CENSUS_ATTEMPTS }, () => String(member)));
                expect(probe.mock.calls.filter(([pid, signal]) => pid === member && signal === 0)).toHaveLength(
                    CENSUS_ATTEMPTS * 2
                );
            } finally {
                probe.mockRestore();
            }
        });
    });

    it('resolves a cohort member whose PID is a defunct foreign-user occupant', () => {
        withDarwinPlatform(() => {
            const member = 900089;
            const clock = fixedClock(Date.parse('2000-01-03T00:00:00.000Z'));
            const originalKill = process.kill;
            const probe = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
                if (pid === member && signal === 0) {
                    return true;
                }
                return originalKill.call(process, pid, signal);
            });
            const withMember = [identityRow(process.pid), identityRow(member)].join('\n');
            const foreignDefunct = [identityRow(process.pid), identityRowFor(uid + 1, member, 'Z', oldBirth)].join(
                '\n'
            );
            try {
                const census = cohortShell({
                    identities: (sample) => (sample % 3 === 0 ? withMember : foreignDefunct),
                    broad: () => catalog,
                    targeted: () => {
                        throw new Error('unexpected scoped inspection');
                    },
                });
                expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(false);
                expect(census.broadCalls()).toBe(1);
                expect(census.lsofCalls()).toBe(1);
                expect(census.selections()).toEqual([]);
                expect(probe.mock.calls.filter(([pid, signal]) => pid === member && signal === 0)).toHaveLength(0);
            } finally {
                probe.mockRestore();
            }
        });
    });

    it('keeps a reaped PID unresolved when a same-birth foreign-user occupant exists', () => {
        withDarwinPlatform(() => {
            const member = reapedPid();
            const clock = fixedClock(Date.parse('2000-01-03T00:00:00.000Z'));
            const withMember = [identityRow(process.pid), identityRow(member)].join('\n');
            const foreignSameBirth = [identityRow(process.pid), identityRowFor(uid + 1, member, 'S', oldBirth)].join(
                '\n'
            );
            const census = cohortShell({
                identities: (sample) => (sample % 3 === 0 ? withMember : foreignSameBirth),
                broad: () => catalog,
                targeted: () => entry(member, '/repo/lane'),
            });
            expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(true);
            expect(census.broadCalls()).toBe(1);
            expect(census.lsofCalls()).toBe(2);
            expect(census.selections()).toEqual([String(member)]);
        });
    });

    it.each(['defunct', 'gone'] as const)(
        'detects a holder reusing a PID after a %s predecessor when the holder is live in the cohort',
        (predecessor) => {
            withDarwinPlatform(() => {
                const reused = 900030;
                const pending = 900031;
                const clock = fixedClock(Date.parse('2000-01-03T00:00:00.000Z'));
                const cleanRows = [identityRow(process.pid), identityRow(pending)];
                if (predecessor === 'defunct') {
                    cleanRows.splice(1, 0, identityRow(reused, 'Z'));
                }
                const cleanSample = cleanRows.join('\n');
                const holderRows = [
                    identityRow(process.pid),
                    identityRow(reused, 'S', newBirth),
                    identityRow(pending),
                ].join('\n');
                const census = cohortShell({
                    identities: (sample) => (sample >= 3 ? holderRows : cleanSample),
                    broad: (call) => (call === 0 ? catalog : `${catalog}${entry(reused, '/repo/lane')}`),
                    targeted: () => '',
                });
                expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(true);
                expect(census.broadCalls()).toBe(2);
                expect(census.lsofCalls()).toBe(3);
                expect(census.selections()).toEqual([String(pending)]);
            });
        }
    );

    it('does not reuse a clean observation after a holder replaces that PID before the next cohort', () => {
        withDarwinPlatform(() => {
            const reused = 900040;
            const pending = 900041;
            const covered = 900042;
            const clock = fixedClock(Date.parse('2000-01-03T00:00:00.000Z'));
            const cleanRows = [identityRow(process.pid), identityRow(reused), identityRow(pending)].join('\n');
            const holderRows = [
                identityRow(process.pid),
                identityRow(reused, 'S', newBirth),
                identityRow(covered),
            ].join('\n');
            const census = cohortShell({
                identities: (sample) => (sample >= 3 ? holderRows : cleanRows),
                broad: (call) => (call === 0 ? `${catalog}${entry(reused)}` : `${catalog}${entry(covered)}`),
                targeted: (_command, args) => {
                    const selected = new Set((args[args.indexOf('-p') + 1] ?? '').split(',').map(Number));
                    return selected.has(reused) ? entry(reused, '/repo/lane') : '';
                },
            });
            expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(true);
            expect(census.broadCalls()).toBe(2);
            expect(census.lsofCalls()).toBe(4);
            expect(census.selections()).toEqual([String(pending), String(reused)]);
        });
    });

    it('ignores each identity sample’s own ps child as a cohort member', () => {
        withDarwinPlatform(() => {
            const clock = fixedClock(Date.parse('2000-01-02T00:00:00.000Z'));
            const census = cohortShell({
                identities: (_sample, inspectorPid) => {
                    const rows = [identityRow(process.pid)];
                    for (let pid = 910000; pid <= inspectorPid; pid++) {
                        rows.push(identityRow(pid, 'S', newBirth));
                    }
                    return rows.join('\n');
                },
                targeted: () => {
                    throw new Error('unexpected scoped inspection');
                },
            });
            expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(false);
            expect(clock.waits).toEqual([]);
            expect(census.broadCalls()).toBe(1);
            expect(census.lsofCalls()).toBe(1);
            expect(census.selections()).toEqual([]);
            expect(census.identitySamples()).toBe(2);
        });
    });

    it('inspects a holder whose PID was used by an earlier inspector when it is live in the cohort', () => {
        withDarwinPlatform(() => {
            const pending = 900050;
            const reusedInspector = 910000;
            const clock = fixedClock(Date.parse('2000-01-03T00:00:00.000Z'));
            const firstAttempt = [identityRow(process.pid), identityRow(pending)].join('\n');
            const secondAttempt = [
                identityRow(process.pid),
                identityRow(pending),
                identityRow(reusedInspector, 'S', newBirth),
            ].join('\n');
            const census = cohortShell({
                identities: (sample) => (sample >= 3 ? secondAttempt : firstAttempt),
                targeted: (_command, args) => {
                    const selected = new Set((args[args.indexOf('-p') + 1] ?? '').split(',').map(Number));
                    return selected.has(reusedInspector) ? entry(reusedInspector, '/repo/lane') : '';
                },
            });
            expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(true);
            expect(census.broadCalls()).toBe(2);
            expect(census.lsofCalls()).toBe(4);
            expect(
                census.selections().some((selection) => selection.split(',').map(Number).includes(reusedInspector))
            ).toBe(true);
        });
    });

    it.each([
        {
            name: 'returns an empty catalog',
            targetedOutput: () => '',
            reason: /^open-file inspection has an uncovered successor process$/,
        },
        {
            name: 'returns only other processes',
            targetedOutput: () => catalog,
            reason: /^open-file inspection has an uncovered successor process$/,
        },
        {
            name: 'returns an incomplete catalog',
            targetedOutput: () => 'p1',
            reason: /^open-file inspection was incomplete$/,
        },
    ])('refuses when the targeted scan $name for a live cohort holder', ({ targetedOutput, reason }) => {
        withDarwinPlatform(() => {
            const holder = 900060;
            const clock = fixedClock(Date.parse('2000-01-02T00:00:00.000Z'));
            const rows = [identityRow(process.pid), identityRow(holder)].join('\n');
            const census = cohortShell({
                identities: () => rows,
                targeted: () => targetedOutput(),
            });
            expect(() => laneIsActive('/repo/lane', census.shell, clock.clock)).toThrow(reason);
            expect(census.broadCalls()).toBe(CENSUS_ATTEMPTS);
            expect(census.lsofCalls()).toBe(CENSUS_ATTEMPTS * 2);
            expect(census.selections()).toEqual(Array.from({ length: CENSUS_ATTEMPTS }, () => String(holder)));
        });
    });

    it('vetoes a target reference in an incomplete targeted catalog before checking coverage', () => {
        withDarwinPlatform(() => {
            const holder = 900061;
            const clock = fixedClock(Date.parse('2000-01-02T00:00:00.000Z'));
            const rows = [identityRow(process.pid), identityRow(holder)].join('\n');
            const census = cohortShell({
                identities: () => rows,
                targeted: () => `p${holder}\0\nfcwd\0tDIR\0n/repo/lane\0\nf8\0nmissing-type\0\n`,
            });
            expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(true);
            expect(census.broadCalls()).toBe(1);
            expect(census.lsofCalls()).toBe(2);
            expect(census.selections()).toEqual([String(holder)]);
            expect(census.targetedCalls()).toEqual([
                {
                    args: ['-nP', '-a', '-p', String(holder), '-F0pftn'],
                    options: { preserveStdout: true, unmatchedProcesses: 'allowed' },
                },
            ]);
        });
    });

    it.each(['gone', 'defunct', 'reused'] as const)(
        'resolves a cohort member whose identity becomes %s by the post-scan sample',
        (change) => {
            withDarwinPlatform(() => {
                const holder = change === 'gone' ? reapedPid() : 900070;
                const clock = fixedClock(Date.parse('2000-01-02T00:00:00.000Z'));
                const census = cohortShell({
                    identities: (sample) => {
                        if (sample === 0) {
                            return [identityRow(process.pid), identityRow(holder)].join('\n');
                        }
                        if (change === 'gone') {
                            return identityRow(process.pid);
                        }
                        if (change === 'defunct') {
                            return [identityRow(process.pid), identityRow(holder, 'Z')].join('\n');
                        }
                        return [identityRow(process.pid), identityRow(holder, 'S', newBirth)].join('\n');
                    },
                    targeted: () => {
                        throw new Error('unexpected scoped inspection');
                    },
                });
                expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(false);
                expect(census.broadCalls()).toBe(1);
                expect(census.lsofCalls()).toBe(1);
                expect(census.selections()).toEqual([]);
                expect(census.identitySamples()).toBe(2);
            });
        }
    );

    it.each(['gone', 'defunct', 'reused'] as const)(
        'resolves an unresolved cohort member whose identity becomes %s before the direct scan completes',
        (change) => {
            withDarwinPlatform(() => {
                const holder = change === 'gone' ? reapedPid() : 900071;
                const clock = fixedClock(Date.parse('2000-01-02T00:00:00.000Z'));
                const census = cohortShell({
                    identities: (sample) => {
                        if (sample < 2) {
                            return [identityRow(process.pid), identityRow(holder)].join('\n');
                        }
                        if (change === 'gone') {
                            return identityRow(process.pid);
                        }
                        if (change === 'defunct') {
                            return [identityRow(process.pid), identityRow(holder, 'Z')].join('\n');
                        }
                        return [identityRow(process.pid), identityRow(holder, 'S', newBirth)].join('\n');
                    },
                    targeted: () => '',
                });
                expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(false);
                expect(census.broadCalls()).toBe(1);
                expect(census.lsofCalls()).toBe(2);
                expect(census.selections()).toEqual([String(holder)]);
                expect(census.identitySamples()).toBe(3);
            });
        }
    );

    it('refuses a targeted scan whose current second cannot prove a cohort birth', () => {
        withDarwinPlatform(() => {
            const holder = 900072;
            let now = Date.parse('2000-01-01T00:00:00.900Z');
            const waits: number[] = [];
            const clock = {
                now: () => now,
                wait: (milliseconds: number) => {
                    waits.push(milliseconds);
                    now += milliseconds;
                },
            };
            const rows = [identityRow(process.pid), identityRow(holder)].join('\n');
            const census = cohortShell({
                identities: (sample) => {
                    if (sample % 3 === 1) {
                        now = Date.parse('2000-01-01T00:00:00.500Z');
                    }
                    return rows;
                },
                broad: () => catalog,
                targeted: () => entry(holder),
            });
            expect(() => laneIsActive('/repo/lane', census.shell, clock)).toThrow(
                /^open-file inspection has an uncovered successor process$/
            );
            expect(waits).toEqual([100, 500, 500, 500]);
            expect(census.broadCalls()).toBe(CENSUS_ATTEMPTS);
            expect(census.lsofCalls()).toBe(CENSUS_ATTEMPTS * 2);
            expect(census.selections()).toEqual(Array.from({ length: CENSUS_ATTEMPTS }, () => String(holder)));
        });
    });

    it('returns inactive for an idle lane amid unrelated churn before, during, and after the cut', () => {
        withDarwinPlatform(() => {
            const young = 900080;
            const stable = 900081;
            const exiting = reapedPid();
            const churnDuringWait = [900083, 900084];
            const churnAfterD = [900085, 900086];
            const lateArrival = 900087;
            const lateBirth = 'Sun Jan  2 00:00:01 2000';
            const waits: number[] = [];
            const current = { now: Date.parse('2000-01-02T00:00:00.900Z') };
            const clock = {
                now: () => current.now,
                wait: (milliseconds: number) => {
                    waits.push(milliseconds);
                    current.now += milliseconds;
                },
            };
            const census = cohortShell({
                identities: (sample) => {
                    const rows = [identityRow(process.pid), identityRow(stable), identityRow(young, 'S', newBirth)];
                    if (sample === 0) {
                        rows.push(identityRow(exiting));
                    } else {
                        for (const pid of [...churnDuringWait, ...churnAfterD]) {
                            rows.push(identityRow(pid, 'S', newBirth));
                        }
                        rows.push(identityRow(lateArrival, 'S', lateBirth));
                    }
                    return rows.join('\n');
                },
                broad: () =>
                    [
                        catalog,
                        entry(stable),
                        entry(young),
                        entry(exiting),
                        ...churnDuringWait.map((pid) => entry(pid)),
                        ...churnAfterD.map((pid) => entry(pid)),
                    ].join(''),
            });
            expect(laneIsActive('/repo/lane', census.shell, clock)).toBe(false);
            expect(waits).toEqual([100]);
            expect(census.broadCalls()).toBe(1);
            expect(census.lsofCalls()).toBe(1);
            expect(census.selections()).toEqual([]);
            expect(census.identitySamples()).toBe(2);
        });
    });

    it.skipIf(process.platform !== 'darwin')(
        'returns false on a real clean directory while a same-user zombie exists',
        async () => {
            const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-census-zombie-')));
            const lane = join(root, 'lane');
            mkdirSync(lane);
            const parentProc = spawn(
                'python3',
                [
                    '-c',
                    'import os,time\npid=os.fork()\nif pid==0:\n os._exit(0)\nprint(pid,flush=True)\ntime.sleep(30)',
                ],
                { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }
            );
            const closed = new Promise<void>((_resolve) => {
                parentProc.once('close', () => _resolve());
                parentProc.once('error', () => _resolve());
            });
            try {
                const [chunk] = await once(parentProc.stdout, 'data', { signal: AbortSignal.timeout(5_000) });
                const zombiePid = Number(String(chunk).trim());
                await vi.waitFor(
                    () => {
                        const stat = execFileSync('ps', ['-p', String(zombiePid), '-o', 'stat='], {
                            encoding: 'utf8',
                        }).trim();
                        expect(stat.startsWith('Z')).toBe(true);
                        expect(parentProc.pid).toBeDefined();
                        const births = nativeCapture('ps', ['-o', 'lstart=', '-p', `${parentProc.pid},${zombiePid}`], {
                            processClock: 'utc',
                        })
                            .trim()
                            .split('\n');
                        expect(births).toHaveLength(2);
                        for (const birth of births) {
                            const timestamp = Date.parse(`${birth.trim()} UTC`);
                            expect(Number.isFinite(timestamp)).toBe(true);
                            expect(timestamp).toBeLessThan(Math.floor(Date.now() / 1000) * 1000);
                        }
                    },
                    { timeout: 5_000 }
                );
                expect(laneIsActive(lane, { capture: nativeCapture })).toBe(false);
            } finally {
                if (parentProc.pid !== undefined && parentProc.exitCode === null && parentProc.signalCode === null) {
                    parentProc.kill('SIGKILL');
                    await closed;
                }
                rmSync(root, { recursive: true, force: true });
            }
        },
        30_000
    );

    it.skipIf(process.platform !== 'darwin')(
        'reports a real clean disposable lane inactive',
        () => {
            const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-census-clean-')));
            const lane = join(root, 'lane');
            mkdirSync(lane);
            try {
                expect(laneIsActive(lane, { capture: nativeCapture })).toBe(false);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        },
        30_000
    );

    it.skipIf(process.platform !== 'darwin')(
        'observes a real holder whose working directory is outside the temporary worktree',
        async () => {
            const f = fixture();
            const child = spawn(
                process.execPath,
                [
                    '-e',
                    `const fs=require('node:fs');fs.openSync(${JSON.stringify(join(f.lane, 'tracked'))},'r');process.stdout.write('ready');setInterval(()=>{},1000);`,
                ],
                { cwd: f.root, stdio: ['ignore', 'pipe', 'pipe'] }
            );
            try {
                await once(child.stdout, 'data');
                const native = shellPort(
                    {
                        ...f.shell,
                        capture: (command, args, options) =>
                            f.shell.capture(
                                command,
                                command === 'lsof' ? [...args, '-p', String(child.pid)] : args,
                                options
                            ),
                    },
                    f.root
                );
                expect(native.active(f.lane)).toBe(true);
            } finally {
                child.kill();
                await once(child, 'exit');
                f.dispose();
            }
        },
        30_000
    );

    it.skipIf(process.platform !== 'darwin')(
        'reports active for a live child that inherited a lane descriptor after its parent exited',
        async () => {
            const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-census-inherit-')));
            const lane = join(root, 'lane');
            mkdirSync(lane);
            const heldFile = join(lane, 'held');
            writeFileSync(heldFile, 'held');
            const parentScript = [
                "const { spawn } = require('node:child_process');",
                "const fs = require('node:fs');",
                `const fd = fs.openSync(${JSON.stringify(heldFile)}, 'r');`,
                "const child = spawn('/bin/sleep', ['300'], {",
                `    cwd: ${JSON.stringify(root)},`,
                "    stdio: ['ignore', 'ignore', 'ignore', fd],",
                '    detached: true,',
                '});',
                'child.unref();',
                'process.stdout.write(String(child.pid));',
            ].join('\n');
            const parent = spawnSync(process.execPath, ['-e', parentScript], {
                encoding: 'utf8',
                timeout: 10_000,
            });
            expect(parent.error).toBeUndefined();
            expect(parent.status).toBe(0);
            const childPid = Number(parent.stdout);
            expect(Number.isSafeInteger(childPid)).toBe(true);
            const liveChildPid = childPid;
            try {
                await vi.waitFor(
                    () => {
                        expect(process.kill(liveChildPid, 0)).toBe(true);
                        const ppid = Number(
                            execFileSync('ps', ['-o', 'ppid=', '-p', String(liveChildPid)], {
                                encoding: 'utf8',
                            }).trim()
                        );
                        expect(ppid).toBe(1);
                    },
                    { timeout: 5_000 }
                );
                const selectChild: ShellRunner['capture'] = (command, args, options) => {
                    if (command === 'ps' && args[1]?.includes('lstart=')) {
                        const output = nativeCapture(command, args, options);
                        return output
                            .split('\n')
                            .filter((line) => {
                                const pid = Number(line.trim().split(/\s+/)[0]);
                                return pid === process.pid || pid === liveChildPid;
                            })
                            .join('\n');
                    }
                    if (command === 'lsof' && !args.includes('-p')) {
                        return `p${process.pid}\0\nfcwd\0tDIR\0n${root}\0\n`;
                    }
                    return nativeCapture(command, args, options);
                };
                expect(laneIsActive(lane, { capture: selectChild })).toBe(true);
            } finally {
                stopLiveChild(liveChildPid);
                rmSync(root, { recursive: true, force: true });
            }
        },
        30_000
    );
});

describe('failed removal ownership retry in cleanupLanes (#5706)', { timeout: 30_000 }, () => {
    it('retries an exact owned remainder after native removal dropped registration', () => {
        const f = fixture();
        try {
            const adminPath = realpathSync(join(f.root, '.git/worktrees/author'));
            let first = true;
            const failingPort: CleanupPort = {
                ...f.port,
                removal: {
                    ...f.port.removal,
                    remove: () => {
                        if (first) {
                            first = false;
                            rmSync(adminPath, { recursive: true, force: true });
                            throw new Error('ENOTEMPTY: directory not empty');
                        }
                    },
                },
            };
            const firstOutcomes = cleanupLanes(failingPort);
            expect(firstOutcomes.find((o) => o.lane === f.lane)?.status).toBe('pending');
            expect(existsSync(f.lane)).toBe(true);
            expect(f.port.removal.ownership?.hasPreserved(f.lane)).toBe(true);

            f.advance();
            const secondOutcomes = cleanupLanes(f.port);
            expect(secondOutcomes.find((o) => o.lane === f.lane)?.status).toBe('removed');
            expect(existsSync(f.lane)).toBe(false);
            expect(f.port.removal.ownership?.hasPreserved(f.lane)).toBe(false);
        } finally {
            f.dispose();
        }
    });

    it.each(['dirtied', 'recreated'])(
        'protects a %s owned remainder without checkpointing removal authority',
        (kind) => {
            const f = fixture();
            try {
                const adminPath = realpathSync(join(f.root, '.git/worktrees/author'));
                cleanupLanes(f.port, undefined, true);
                writeGuardFailureReceipt(f.root, guardReceipt(f.head));

                const failingManualPort = {
                    ...f.port.removal,
                    remove: () => {
                        rmSync(adminPath, { recursive: true, force: true });
                        throw new Error('ENOTEMPTY: directory not empty');
                    },
                };
                expect(() => removeLane(f.lane, failingManualPort)).toThrow('ENOTEMPTY: directory not empty');
                expect(readCleanupRecords(f.root)[0]?.removal).toBeUndefined();

                if (kind === 'dirtied') {
                    writeFileSync(join(f.lane, 'unexpected.txt'), 'new file\n');
                } else {
                    const backup = join(f.root, 'backup-author');
                    execFileSync('cp', ['-a', f.lane, backup]);
                    rmSync(f.lane, { recursive: true, force: true });
                    execFileSync('mv', [backup, f.lane]);
                }
                const outcomes = cleanupLanes(f.port);
                expect(outcomes.find((o) => o.lane === f.lane)?.status).toBe('protected');
                expect(readCleanupRecords(f.root)[0]?.removal).toBeUndefined();
                expect(existsSync(f.lane)).toBe(true);
                expect(f.port.removal.ownership?.hasPreserved(f.lane)).toBe(true);
            } finally {
                f.dispose();
            }
        }
    );
});

describe('detached review-probe failed-removal retry in cleanupLanes (#5186)', { timeout: 30_000 }, () => {
    function setupReviewProbe(f: ReturnType<typeof fixture>, locked: boolean) {
        const probe = join(f.root, '.agents/review-worktrees/5091-probe');
        mkdirSync(join(probe, '..'), { recursive: true });
        f.git(['worktree', 'add', '--detach', probe, f.head]);
        if (locked) {
            f.git(['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, probe]);
        }
        const resolvedProbe = realpathSync(probe);
        const adminPath = realpathSync(join(f.root, '.git/worktrees/5091-probe'));
        const probePr: PullRequest = {
            ...f.pr,
            number: 5091,
            headRefOid: f.head,
        };
        const basePort: CleanupPort = {
            ...f.port,
            removal: {
                ...f.port.removal,
                commitPullRequests: () => [probePr],
                pullRequests: (branchOrSha) => (branchOrSha === f.head ? [probePr] : [f.pr]),
            },
        };
        return { probe: resolvedProbe, adminPath, basePort };
    }

    it.each([
        ['unlocked', false],
        ['author-locked', true],
    ])('records honest pending status then removes an %s detached review probe on the next pass', (_label, locked) => {
        const f = fixture();
        try {
            const { probe, adminPath, basePort } = setupReviewProbe(f, locked);
            let first = true;
            const failingPort: CleanupPort = {
                ...basePort,
                removal: {
                    ...basePort.removal,
                    remove: (path) => {
                        if (path === probe && first) {
                            first = false;
                            rmSync(adminPath, { recursive: true, force: true });
                            throw new Error('ENOTEMPTY: directory not empty');
                        }
                        basePort.removal.remove(path);
                    },
                },
            };

            const firstOutcomes = cleanupLanes(failingPort);
            expect(firstOutcomes.find((o) => o.lane === probe)).toMatchObject({
                status: 'pending',
                reason: expect.stringContaining('ENOTEMPTY'),
            });
            expect(existsSync(probe)).toBe(true);
            expect(basePort.removal.ownership?.hasPreserved(probe)).toBe(true);

            f.advance();
            const secondOutcomes = cleanupLanes(basePort);
            expect(secondOutcomes.find((o) => o.lane === probe)?.status).toBe('removed');
            expect(existsSync(probe)).toBe(false);
            expect(basePort.removal.ownership?.hasPreserved(probe)).toBe(false);
        } finally {
            f.dispose();
        }
    });

    // Real-Git fixture cases exceeded the 5 s default on a loaded host.
    it.each(['dirtied', 'recreated'])(
        'protects a %s detached review-probe remainder without checkpointing removal authority or tripping backoff',
        { timeout: 30_000 },
        (kind) => {
            const f = fixture();
            try {
                const { probe, adminPath, basePort } = setupReviewProbe(f, false);
                cleanupLanes(basePort, undefined, true);

                const failingManualPort = {
                    ...basePort.removal,
                    remove: () => {
                        rmSync(adminPath, { recursive: true, force: true });
                        throw new Error('ENOTEMPTY: directory not empty');
                    },
                };
                expect(() => removeLane(probe, failingManualPort)).toThrow('ENOTEMPTY: directory not empty');
                const beforeRecord = readCleanupRecords(f.root).find((record) => record.identity.path === probe);
                expect(beforeRecord?.removal).toBeUndefined();

                if (kind === 'dirtied') {
                    writeFileSync(join(probe, 'unexpected.txt'), 'new file\n');
                } else {
                    const backup = join(f.root, 'backup-probe');
                    execFileSync('cp', ['-a', probe, backup]);
                    rmSync(probe, { recursive: true, force: true });
                    execFileSync('mv', [backup, probe]);
                }

                const outcomes = cleanupLanes(basePort);
                expect(outcomes.find((o) => o.lane === probe)?.status).toBe('protected');
                const afterRecord = readCleanupRecords(f.root).find((record) => record.identity.path === probe);
                expect(afterRecord?.removal).toBeUndefined();
                expect(existsSync(join(cleanupDirectory(f.root), 'inspection-backoff.json'))).toBe(false);
                expect(existsSync(probe)).toBe(true);
                expect(basePort.removal.ownership?.hasPreserved(probe)).toBe(true);
            } finally {
                f.dispose();
            }
        }
    );
});
