import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    chmodSync,
    existsSync,
    linkSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    AUTHOR_BOT_NODE_ID,
    AUTHOR_LOCK_REASON,
    REQUIRED_REPOSITORY,
    spawnCapture,
    spawnRun,
} from '../githubAppIdentity.ts';
import {
    TRUSTED_COMMON_DIR_ENV,
    TRUSTED_GH_PATH_ENV,
    TRUSTED_GIT_PATH_ENV,
    TRUSTED_ORIGIN_COMMIT_ENV,
    TRUSTED_PRIMARY_ROOT_ENV,
} from '../prContract.ts';
import { writeLaneStack, type LaneStack, type StackParent } from '../stackedLanes.ts';
import {
    handleSyncFailureCliGate,
    probePathWithoutSymlinks,
    readActiveSyncFailureManifest,
    recordNonConflictSyncFailure,
    recoverNonConflictSyncFailure,
} from '../syncParentFailureAccounting.ts';
import {
    createSyncFailureInspectionPort,
    MAX_SYNC_FAILURE_FILES,
    parsePorcelainStatusZ,
    parseSyncFailureManifest,
    syncFailureManifestPath,
    validateRelativeSegments,
    type SyncFailureFileRecord,
} from '../syncParentFailureManifest.ts';
import { parseSyncParentArgs, syncParentLane, syncParentShellPort } from '../syncParentLane.ts';

const CHILD_BRANCH = 'fix/5684/child';
const PARENT_BRANCH = 'feat/parent';
const GIT_PATH = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim();
const FIXED_UUID = '11111111-2222-3333-4444-555555555555';
const SECOND_UUID = '66666666-7777-8888-9999-aaaaaaaaaaaa';

const roots: string[] = [];

afterEach(() => {
    for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

function gitEnv(): NodeJS.ProcessEnv {
    return {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Fixture Author',
        GIT_AUTHOR_EMAIL: 'fixture@example.test',
        GIT_COMMITTER_NAME: 'Fixture Author',
        GIT_COMMITTER_EMAIL: 'fixture@example.test',
    };
}

function runGit(cwd: string, args: string[], trim = true): string {
    const out = execFileSync(GIT_PATH, args, { cwd, env: gitEnv(), encoding: 'utf8' });
    return trim ? out.trim() : out;
}

function sha256Hex(buffer: Buffer): string {
    return createHash('sha256').update(buffer).digest('hex');
}

function snapshotFile(root: string, relPath: string): SyncFailureFileRecord {
    const full = join(root, ...relPath.split('/'));
    const stat = lstatSync(full);
    return {
        path: relPath,
        dev: stat.dev,
        ino: stat.ino,
        mode: stat.mode,
        size: stat.size,
        sha256: sha256Hex(readFileSync(full)),
    };
}

function looseObjectPath(repo: string, oid: string): string {
    return join(repo, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
}

type DisposableStackFixture = {
    outside: string;
    primary: string;
    childLane: string;
    forkHead: string;
    parentHead: string;
    descriptor: LaneStack;
    parent: StackParent;
    corruptBlobOid: string;
    corruptBlobPath: string;
    originalBlobBytes: Buffer;
    ignoredPath: string;
    ignoredContent: string;
    ignoredIno: number;
};

function createCorruptableStackFixture(): DisposableStackFixture {
    const container = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-5684-')));
    roots.push(container);
    const outside = join(container, 'outside');
    const primary = join(container, 'primary');
    const childLane = join(primary, '.agents', 'worktrees', 'fix-5684-child');
    mkdirSync(outside, { recursive: true });
    mkdirSync(primary, { recursive: true });

    runGit(primary, ['init', '-q', '-b', 'main']);
    writeFileSync(join(primary, '.gitignore'), 'local-ignored.log\n');
    writeFileSync(join(primary, 'base.txt'), 'base line\n');
    runGit(primary, ['add', '.gitignore', 'base.txt']);
    runGit(primary, ['commit', '-q', '-m', 'chore: base']);
    const forkHead = runGit(primary, ['rev-parse', 'HEAD']);

    runGit(primary, ['checkout', '-q', '-b', PARENT_BRANCH, forkHead]);
    writeFileSync(join(primary, 'a-incoming.ts'), 'export const alpha = 1;\n');
    mkdirSync(join(primary, 'nested'), { recursive: true });
    writeFileSync(join(primary, 'nested', 'b-incoming.ts'), 'export const beta = 2;\n');
    writeFileSync(join(primary, 'z-corrupt.ts'), 'export const gamma = 3;\n');
    runGit(primary, ['add', 'a-incoming.ts', 'nested/b-incoming.ts', 'z-corrupt.ts']);
    runGit(primary, ['commit', '-q', '-m', 'feat: add parent files']);
    const parentHead = runGit(primary, ['rev-parse', 'HEAD']);
    const corruptBlobOid = runGit(primary, ['rev-parse', `${parentHead}:z-corrupt.ts`]);
    const corruptBlobPath = looseObjectPath(primary, corruptBlobOid);
    const originalBlobBytes = readFileSync(corruptBlobPath);

    runGit(primary, ['checkout', '-q', 'main']);
    mkdirSync(dirname(childLane), { recursive: true });
    runGit(primary, [
        'worktree',
        'add',
        '--lock',
        '--reason',
        AUTHOR_LOCK_REASON,
        '-q',
        '-b',
        CHILD_BRANCH,
        childLane,
        forkHead,
    ]);

    const ignoredPath = join(childLane, 'local-ignored.log');
    const ignoredContent = 'keep-me-ignored\n';
    writeFileSync(ignoredPath, ignoredContent);
    const ignoredIno = lstatSync(ignoredPath).ino;

    const descriptor: LaneStack = {
        version: 1,
        childBranch: CHILD_BRANCH,
        parentBranch: PARENT_BRANCH,
        forkHead,
        parentHead: forkHead,
    };
    writeLaneStack(primary, descriptor);

    const parent: StackParent = {
        number: 42,
        branch: PARENT_BRANCH,
        headSha: parentHead,
        state: 'OPEN',
        authorId: AUTHOR_BOT_NODE_ID,
        repository: REQUIRED_REPOSITORY,
    };

    return {
        outside,
        primary,
        childLane,
        forkHead,
        parentHead,
        descriptor,
        parent,
        corruptBlobOid,
        corruptBlobPath,
        originalBlobBytes,
        ignoredPath,
        ignoredContent,
        ignoredIno,
    };
}

function makeShellPort(f: DisposableStackFixture) {
    const env = gitEnv();
    const sessionDir = join(f.outside, 'gh-session');
    mkdirSync(sessionDir, { recursive: true });
    const base = syncParentShellPort({
        lane: f.childLane,
        branch: CHILD_BRANCH,
        primaryRoot: f.primary,
        gitPath: GIT_PATH,
        ghPath: '/usr/bin/false',
        session: {
            configDir: sessionDir,
            env: { GH_TOKEN: 'fixture-unused-token' },
            dispose: () => undefined,
        },
        localEnv: env,
        capture: spawnCapture,
        run: spawnRun,
    });
    return {
        ...base,
        parents: () => [f.parent],
        fetchParent: () => undefined,
    };
}

function makeInspectionPort(childLane: string) {
    const env = gitEnv();
    return createSyncFailureInspectionPort({
        local: (args) => spawnCapture(GIT_PATH, args, { cwd: childLane, env }),
        localRaw: (args) => spawnCapture(GIT_PATH, args, { cwd: childLane, env, trim: false }),
        exists: (path) => {
            try {
                lstatSync(path);
                return true;
            } catch (error) {
                if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
                    return false;
                }
                throw error;
            }
        },
    });
}

function corruptLooseObject(objectPath: string, originalBytes: Buffer): void {
    const corrupted = Buffer.from(originalBytes);
    corrupted[corrupted.length - 1] = (corrupted[corrupted.length - 1] ?? 0) ^ 0xff;
    chmodSync(objectPath, 0o644);
    writeFileSync(objectPath, corrupted);
}

function restoreLooseObject(objectPath: string, originalBytes: Buffer): void {
    chmodSync(objectPath, 0o644);
    writeFileSync(objectPath, originalBytes);
    chmodSync(objectPath, 0o444);
}

describe('non-conflict stack synchronization failure accounting & recovery', () => {
    it('accounts for files materialized by a real ort object-read failure, refuses retry, quarantines safely, and allows sync after repair', () => {
        const f = createCorruptableStackFixture();
        const port = makeShellPort(f);
        corruptLooseObject(f.corruptBlobPath, f.originalBlobBytes);

        let failureMessage = '';
        try {
            syncParentLane(f.descriptor, port, f.childLane);
            expect.fail('expected non-conflict merge failure');
        } catch (error) {
            failureMessage = error instanceof Error ? error.message : String(error);
        }

        const active = readActiveSyncFailureManifest(f.primary, CHILD_BRANCH);
        expect(active).toBeDefined();
        const manifest = active?.manifest;
        expect(manifest?.recoverable).toBe(true);
        expect(manifest?.headBefore).toBe(f.forkHead);
        expect(manifest?.headAfter).toBe(f.forkHead);
        expect(manifest?.headUnchanged).toBe(true);
        expect(manifest?.mergeHeadPresent).toBe(false);
        expect(manifest?.unmergedPaths).toEqual([]);
        expect(manifest?.descriptor.parentPullRequest).toBe(f.parent.number);
        expect(manifest?.descriptor.parentHead).toBe(f.forkHead);
        expect(manifest?.nonRecoverableEntries).toEqual([]);
        expect(manifest?.files.length).toBeGreaterThan(0);

        const accountedPaths = manifest?.files.map((entry) => entry.path) ?? [];
        expect(accountedPaths).toContain('a-incoming.ts');
        expect(accountedPaths).toContain('nested/b-incoming.ts');
        expect(accountedPaths).not.toContain('local-ignored.log');

        for (const record of manifest?.files ?? []) {
            expect(snapshotFile(f.childLane, record.path)).toEqual(record);
        }

        expect(failureMessage).toContain(active?.manifestPath ?? '');
        expect(failureMessage).toContain(`accountedFiles=${manifest!.files.length}`);
        expect(failureMessage).toContain(`--recover-failure ${manifest!.failureId}`);
        expect(lstatSync(f.ignoredPath).ino).toBe(f.ignoredIno);
        expect(readFileSync(f.ignoredPath, 'utf8')).toBe(f.ignoredContent);

        expect(() => syncParentLane(f.descriptor, port, f.childLane)).toThrow(
            new RegExp(
                `active non-conflict stack synchronization failure.*--recover-failure ${manifest!.failureId}`,
                's'
            )
        );

        const receipt = recoverNonConflictSyncFailure({
            primaryRoot: f.primary,
            lanePath: f.childLane,
            branch: CHILD_BRANCH,
            descriptor: manifest!.descriptor,
            failureId: manifest!.failureId,
            git: makeInspectionPort(f.childLane),
        });

        expect(receipt.quarantinedCount).toBe(manifest?.files.length);
        expect(receipt.untouchedForeignPaths).toEqual([]);
        expect(receipt.childCleanAfterRecovery).toBe(true);
        expect(receipt.headBefore).toBe(f.forkHead);
        expect(receipt.headAfter).toBe(f.forkHead);

        const quarantineFilesRoot = join(manifest!.quarantineRoot, 'files');
        for (const record of manifest?.files ?? []) {
            expect(existsSync(join(f.childLane, ...record.path.split('/')))).toBe(false);
            expect(snapshotFile(quarantineFilesRoot, record.path)).toEqual(record);
        }

        expect(existsSync(syncFailureManifestPath(f.primary, CHILD_BRANCH))).toBe(false);
        expect(existsSync(join(manifest!.quarantineRoot, 'manifest.json'))).toBe(true);
        expect(existsSync(join(manifest!.quarantineRoot, 'recovery-receipt.json'))).toBe(true);
        expect(runGit(f.childLane, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], false)).toBe('');
        expect(lstatSync(f.ignoredPath).ino).toBe(f.ignoredIno);
        expect(readFileSync(f.ignoredPath, 'utf8')).toBe(f.ignoredContent);

        restoreLooseObject(f.corruptBlobPath, f.originalBlobBytes);
        const syncedHead = syncParentLane(manifest!.descriptor, port, f.childLane);
        expect(port.isAncestor(f.parentHead, syncedHead)).toBe(true);
        expect(runGit(f.childLane, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], false)).toBe('');
    });

    it('preserves foreign untracked files during recovery and leaves normal sync refusing dirty child', () => {
        const f = createCorruptableStackFixture();
        const port = makeShellPort(f);
        corruptLooseObject(f.corruptBlobPath, f.originalBlobBytes);

        expect(() => syncParentLane(f.descriptor, port, f.childLane)).toThrow(/non-conflict stack synchronization/);
        const active = readActiveSyncFailureManifest(f.primary, CHILD_BRANCH)!;

        const foreignRoot = join(f.childLane, 'foreign-root.txt');
        const foreignNested = join(f.childLane, 'nested', 'foreign-nested.txt');
        mkdirSync(dirname(foreignNested), { recursive: true });
        writeFileSync(foreignRoot, 'foreign-root-data\n');
        writeFileSync(foreignNested, 'foreign-nested-data\n');
        const foreignRootIno = lstatSync(foreignRoot).ino;
        const foreignNestedIno = lstatSync(foreignNested).ino;

        const receipt = recoverNonConflictSyncFailure({
            primaryRoot: f.primary,
            lanePath: f.childLane,
            branch: CHILD_BRANCH,
            descriptor: active.manifest.descriptor,
            failureId: active.manifest.failureId,
            git: makeInspectionPort(f.childLane),
        });

        expect(receipt.childCleanAfterRecovery).toBe(false);
        expect(receipt.untouchedForeignPaths).toEqual(['foreign-root.txt', 'nested/foreign-nested.txt']);
        expect(lstatSync(foreignRoot).ino).toBe(foreignRootIno);
        expect(readFileSync(foreignRoot, 'utf8')).toBe('foreign-root-data\n');
        expect(lstatSync(foreignNested).ino).toBe(foreignNestedIno);
        expect(readFileSync(foreignNested, 'utf8')).toBe('foreign-nested-data\n');

        expect(() => syncParentLane(active.manifest.descriptor, port, f.childLane)).toThrow(/uncommitted changes/);
    });

    it.each(['content', 'inode', 'mode'] as const)(
        'refuses recovery before moving any file when an accounted file changes (%s)',
        (mutation) => {
            const f = createCorruptableStackFixture();
            const port = makeShellPort(f);
            corruptLooseObject(f.corruptBlobPath, f.originalBlobBytes);

            expect(() => syncParentLane(f.descriptor, port, f.childLane)).toThrow(/non-conflict stack synchronization/);
            const active = readActiveSyncFailureManifest(f.primary, CHILD_BRANCH)!;
            const targetPath = join(f.childLane, 'a-incoming.ts');
            const untouchedPath = join(f.childLane, 'nested', 'b-incoming.ts');
            const untouchedBefore = snapshotFile(f.childLane, 'nested/b-incoming.ts');

            if (mutation === 'content') {
                writeFileSync(targetPath, 'mutated content\n');
            } else if (mutation === 'inode') {
                const contents = readFileSync(targetPath);
                const replacement = `${targetPath}.replacement`;
                writeFileSync(replacement, contents);
                renameSync(replacement, targetPath);
            } else {
                chmodSync(targetPath, 0o755);
            }

            expect(() =>
                recoverNonConflictSyncFailure({
                    primaryRoot: f.primary,
                    lanePath: f.childLane,
                    branch: CHILD_BRANCH,
                    descriptor: active.manifest.descriptor,
                    failureId: active.manifest.failureId,
                    git: makeInspectionPort(f.childLane),
                })
            ).toThrow(/identity or content changed/);

            expect(existsSync(targetPath)).toBe(true);
            expect(snapshotFile(f.childLane, 'nested/b-incoming.ts')).toEqual(untouchedBefore);
            expect(existsSync(join(active.manifest.quarantineRoot, 'files', 'nested', 'b-incoming.ts'))).toBe(false);
            expect(existsSync(active.manifestPath)).toBe(true);
            expect(existsSync(untouchedPath)).toBe(true);
        }
    );

    it('supports safe resume after partial-recovery interruption and refuses tampered or dual-copy states', () => {
        const f = createCorruptableStackFixture();
        const port = makeShellPort(f);
        corruptLooseObject(f.corruptBlobPath, f.originalBlobBytes);

        expect(() => syncParentLane(f.descriptor, port, f.childLane)).toThrow(/non-conflict stack synchronization/);
        const active = readActiveSyncFailureManifest(f.primary, CHILD_BRANCH)!;
        expect(active.manifest.files.length).toBeGreaterThanOrEqual(2);

        let moved = 0;
        expect(() =>
            recoverNonConflictSyncFailure({
                primaryRoot: f.primary,
                lanePath: f.childLane,
                branch: CHILD_BRANCH,
                descriptor: active.manifest.descriptor,
                failureId: active.manifest.failureId,
                git: makeInspectionPort(f.childLane),
                renameFile: (from, to) => {
                    if (moved === 1) {
                        throw new Error('simulated crash mid-recovery');
                    }
                    renameSync(from, to);
                    moved += 1;
                },
            })
        ).toThrow('simulated crash mid-recovery');

        const first = active.manifest.files[0]!;
        const second = active.manifest.files[1]!;
        const firstDest = join(active.manifest.quarantineRoot, 'files', ...first.path.split('/'));
        const firstSource = join(f.childLane, ...first.path.split('/'));
        const secondSource = join(f.childLane, ...second.path.split('/'));
        expect(existsSync(firstSource)).toBe(false);
        expect(snapshotFile(join(active.manifest.quarantineRoot, 'files'), first.path)).toEqual(first);
        expect(snapshotFile(f.childLane, second.path)).toEqual(second);
        expect(existsSync(active.manifestPath)).toBe(true);

        writeFileSync(firstSource, 'recreated source copy\n');
        expect(() =>
            recoverNonConflictSyncFailure({
                primaryRoot: f.primary,
                lanePath: f.childLane,
                branch: CHILD_BRANCH,
                descriptor: active.manifest.descriptor,
                failureId: active.manifest.failureId,
                git: makeInspectionPort(f.childLane),
            })
        ).toThrow(/both source and quarantine copy exist/);
        unlinkSync(firstSource);

        const originalQuarantinedBytes = readFileSync(firstDest);
        writeFileSync(firstDest, 'tampered quarantine copy\n');
        expect(() =>
            recoverNonConflictSyncFailure({
                primaryRoot: f.primary,
                lanePath: f.childLane,
                branch: CHILD_BRANCH,
                descriptor: active.manifest.descriptor,
                failureId: active.manifest.failureId,
                git: makeInspectionPort(f.childLane),
            })
        ).toThrow(/quarantined copy identity or content changed/);
        writeFileSync(firstDest, originalQuarantinedBytes);

        const receipt = recoverNonConflictSyncFailure({
            primaryRoot: f.primary,
            lanePath: f.childLane,
            branch: CHILD_BRANCH,
            descriptor: active.manifest.descriptor,
            failureId: active.manifest.failureId,
            git: makeInspectionPort(f.childLane),
        });

        expect(receipt.childCleanAfterRecovery).toBe(true);
        expect(existsSync(secondSource)).toBe(false);
        expect(existsSync(active.manifestPath)).toBe(false);
        expect(existsSync(join(active.manifest.quarantineRoot, 'manifest.json'))).toBe(true);
        expect(existsSync(join(active.manifest.quarantineRoot, 'recovery-receipt.json'))).toBe(true);
    });

    it('resumes cleanly after crash between recovery-receipt.json write and manifest archive even with a different clock', () => {
        const f = createCorruptableStackFixture();
        const port = makeShellPort(f);
        corruptLooseObject(f.corruptBlobPath, f.originalBlobBytes);
        expect(() => syncParentLane(f.descriptor, port, f.childLane)).toThrow(/non-conflict stack synchronization/);
        const active = readActiveSyncFailureManifest(f.primary, CHILD_BRANCH)!;
        const qFiles = join(active.manifest.quarantineRoot, 'files');
        mkdirSync(qFiles, { recursive: true, mode: 0o700 });
        for (const record of active.manifest.files) {
            const dest = join(qFiles, ...record.path.split('/'));
            mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
            renameSync(join(f.childLane, ...record.path.split('/')), dest);
        }
        const originalReceipt = {
            version: 1,
            failureId: active.manifest.failureId,
            recoveredAt: '2026-12-25T01:02:03.000Z',
            branch: CHILD_BRANCH,
            laneRealPath: active.manifest.laneRealPath,
            headBefore: active.manifest.headBefore,
            headAfter: active.manifest.headBefore,
            quarantineRoot: active.manifest.quarantineRoot,
            quarantinedCount: active.manifest.files.length,
            untouchedForeignPaths: [],
            childCleanAfterRecovery: true,
            files: active.manifest.files,
        };
        const receiptPath = join(active.manifest.quarantineRoot, 'recovery-receipt.json');
        writeFileSync(receiptPath, `${JSON.stringify({ ...originalReceipt, quarantinedCount: 999 }, null, 2)}\n`);
        expect(() =>
            recoverNonConflictSyncFailure({
                primaryRoot: f.primary,
                lanePath: f.childLane,
                branch: CHILD_BRANCH,
                descriptor: active.manifest.descriptor,
                failureId: active.manifest.failureId,
                git: makeInspectionPort(f.childLane),
                now: () => new Date('2026-12-25T09:00:00.000Z'),
            })
        ).toThrow(/does not match current recovery state/);

        writeFileSync(receiptPath, `${JSON.stringify(originalReceipt, null, 2)}\n`);
        const resumed = recoverNonConflictSyncFailure({
            primaryRoot: f.primary,
            lanePath: f.childLane,
            branch: CHILD_BRANCH,
            descriptor: active.manifest.descriptor,
            failureId: active.manifest.failureId,
            git: makeInspectionPort(f.childLane),
            now: () => new Date('2026-12-25T09:00:00.000Z'),
        });

        expect(resumed.recoveredAt).toBe('2026-12-25T01:02:03.000Z');
        expect(resumed.childCleanAfterRecovery).toBe(true);
        expect(existsSync(active.manifestPath)).toBe(false);
        expect(existsSync(join(active.manifest.quarantineRoot, 'manifest.json'))).toBe(true);
    });

    it('resumes cleanly from a hardlinked manifest.json between linkSync and unlinkSync and refuses a different inode', () => {
        const f = createCorruptableStackFixture();
        const port = makeShellPort(f);
        corruptLooseObject(f.corruptBlobPath, f.originalBlobBytes);
        expect(() => syncParentLane(f.descriptor, port, f.childLane)).toThrow(/non-conflict stack synchronization/);
        const active = readActiveSyncFailureManifest(f.primary, CHILD_BRANCH)!;
        const qFiles = join(active.manifest.quarantineRoot, 'files');
        mkdirSync(qFiles, { recursive: true, mode: 0o700 });
        for (const record of active.manifest.files) {
            const dest = join(qFiles, ...record.path.split('/'));
            mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
            renameSync(join(f.childLane, ...record.path.split('/')), dest);
        }
        const receiptPath = join(active.manifest.quarantineRoot, 'recovery-receipt.json');
        writeFileSync(
            receiptPath,
            `${JSON.stringify(
                {
                    version: 1,
                    failureId: active.manifest.failureId,
                    recoveredAt: '2026-12-25T01:02:03.000Z',
                    branch: CHILD_BRANCH,
                    laneRealPath: active.manifest.laneRealPath,
                    headBefore: active.manifest.headBefore,
                    headAfter: active.manifest.headBefore,
                    quarantineRoot: active.manifest.quarantineRoot,
                    quarantinedCount: active.manifest.files.length,
                    untouchedForeignPaths: [],
                    childCleanAfterRecovery: true,
                    files: active.manifest.files,
                },
                null,
                2
            )}\n`
        );
        const archivePath = join(active.manifest.quarantineRoot, 'manifest.json');
        writeFileSync(archivePath, readFileSync(active.manifestPath));
        expect(() =>
            recoverNonConflictSyncFailure({
                primaryRoot: f.primary,
                lanePath: f.childLane,
                branch: CHILD_BRANCH,
                descriptor: active.manifest.descriptor,
                failureId: active.manifest.failureId,
                git: makeInspectionPort(f.childLane),
            })
        ).toThrow(/archive path already exists/);
        unlinkSync(archivePath);

        linkSync(active.manifestPath, archivePath);
        const resumed = recoverNonConflictSyncFailure({
            primaryRoot: f.primary,
            lanePath: f.childLane,
            branch: CHILD_BRANCH,
            descriptor: active.manifest.descriptor,
            failureId: active.manifest.failureId,
            git: makeInspectionPort(f.childLane),
        });
        expect(resumed.childCleanAfterRecovery).toBe(true);
        expect(existsSync(active.manifestPath)).toBe(false);
        expect(existsSync(archivePath)).toBe(true);
    });

    it('canonicalizes primaryRoot so recording and recovering via symlink alias succeeds', () => {
        const f = createCorruptableStackFixture();
        const primaryAlias = join(f.outside, 'primary-alias');
        symlinkSync(f.primary, primaryAlias);
        const port = makeShellPort({ ...f, primary: primaryAlias });
        corruptLooseObject(f.corruptBlobPath, f.originalBlobBytes);
        expect(() => syncParentLane(f.descriptor, port, f.childLane)).toThrow(/non-conflict stack synchronization/);

        const active = readActiveSyncFailureManifest(primaryAlias, CHILD_BRANCH)!;
        expect(active.manifest.quarantineRoot.startsWith(realpathSync(f.primary))).toBe(true);
        expect(active.manifestPath.startsWith(realpathSync(f.primary))).toBe(true);

        const receipt = recoverNonConflictSyncFailure({
            primaryRoot: primaryAlias,
            lanePath: f.childLane,
            branch: CHILD_BRANCH,
            descriptor: active.manifest.descriptor,
            failureId: active.manifest.failureId,
            git: makeInspectionPort(f.childLane),
        });
        expect(receipt.childCleanAfterRecovery).toBe(true);
        expect(existsSync(active.manifestPath)).toBe(false);
        expect(existsSync(join(active.manifest.quarantineRoot, 'manifest.json'))).toBe(true);
    });

    it('refuses recovery before moving any file when manifest.json archive or corrupt/symlinked receipt already exists', () => {
        const f = createCorruptableStackFixture();
        const port = makeShellPort(f);
        corruptLooseObject(f.corruptBlobPath, f.originalBlobBytes);
        expect(() => syncParentLane(f.descriptor, port, f.childLane)).toThrow(/non-conflict stack synchronization/);
        const active = readActiveSyncFailureManifest(f.primary, CHILD_BRANCH)!;
        const first = active.manifest.files[0]!;
        mkdirSync(active.manifest.quarantineRoot, { recursive: true, mode: 0o700 });

        const archivePath = join(active.manifest.quarantineRoot, 'manifest.json');
        writeFileSync(archivePath, '{}');
        expect(() =>
            recoverNonConflictSyncFailure({
                primaryRoot: f.primary,
                lanePath: f.childLane,
                branch: CHILD_BRANCH,
                descriptor: active.manifest.descriptor,
                failureId: active.manifest.failureId,
                git: makeInspectionPort(f.childLane),
            })
        ).toThrow(/archive path already exists/);
        expect(snapshotFile(f.childLane, first.path)).toEqual(first);
        unlinkSync(archivePath);

        const receiptPath = join(active.manifest.quarantineRoot, 'recovery-receipt.json');
        writeFileSync(receiptPath, '{}');
        expect(() =>
            recoverNonConflictSyncFailure({
                primaryRoot: f.primary,
                lanePath: f.childLane,
                branch: CHILD_BRANCH,
                descriptor: active.manifest.descriptor,
                failureId: active.manifest.failureId,
                git: makeInspectionPort(f.childLane),
            })
        ).toThrow(/invalid existing sync failure recovery receipt/);
        expect(snapshotFile(f.childLane, first.path)).toEqual(first);
        unlinkSync(receiptPath);

        writeFileSync(receiptPath, '{not valid json');
        expect(() =>
            recoverNonConflictSyncFailure({
                primaryRoot: f.primary,
                lanePath: f.childLane,
                branch: CHILD_BRANCH,
                descriptor: active.manifest.descriptor,
                failureId: active.manifest.failureId,
                git: makeInspectionPort(f.childLane),
            })
        ).toThrow();
        expect(snapshotFile(f.childLane, first.path)).toEqual(first);
        unlinkSync(receiptPath);

        const decoy = join(f.outside, 'receipt-decoy.json');
        writeFileSync(decoy, '{}');
        symlinkSync(decoy, receiptPath);
        expect(() =>
            recoverNonConflictSyncFailure({
                primaryRoot: f.primary,
                lanePath: f.childLane,
                branch: CHILD_BRANCH,
                descriptor: active.manifest.descriptor,
                failureId: active.manifest.failureId,
                git: makeInspectionPort(f.childLane),
            })
        ).toThrow(/symlink/);
        expect(snapshotFile(f.childLane, first.path)).toEqual(first);
    });

    it('handles CLI gate directly and runs offline runSyncParentCli --recover-failure without gh auth', () => {
        const f = createCorruptableStackFixture();
        const port = makeShellPort(f);
        const env = gitEnv();

        expect(
            handleSyncFailureCliGate(
                {},
                f.primary,
                { path: f.childLane, branch: CHILD_BRANCH },
                f.descriptor,
                GIT_PATH,
                env,
                spawnCapture
            )
        ).toBe(false);

        corruptLooseObject(f.corruptBlobPath, f.originalBlobBytes);
        expect(() => syncParentLane(f.descriptor, port, f.childLane)).toThrow(/non-conflict stack synchronization/);
        const active = readActiveSyncFailureManifest(f.primary, CHILD_BRANCH)!;

        expect(() =>
            handleSyncFailureCliGate(
                {},
                f.primary,
                { path: f.childLane, branch: CHILD_BRANCH },
                active.manifest.descriptor,
                GIT_PATH,
                env,
                spawnCapture
            )
        ).toThrow(/active non-conflict stack synchronization failure/);

        const scriptSource = readFileSync(join(import.meta.dirname, '..', 'syncParentLane.ts'), 'utf8');
        runGit(f.childLane, ['config', `branch.${CHILD_BRANCH}.sourdaw-stack-fork`, f.forkHead]);
        runGit(f.primary, ['checkout', '-q', 'main']);
        mkdirSync(join(f.primary, 'scripts'), { recursive: true });
        writeFileSync(join(f.primary, 'scripts', 'syncParentLane.ts'), scriptSource);
        runGit(f.primary, ['add', 'scripts/syncParentLane.ts']);
        runGit(f.primary, ['commit', '-q', '-m', 'chore: pin syncParentLane']);
        const originCommit = runGit(f.primary, ['rev-parse', 'HEAD']);

        const cliResult = spawnSync(
            process.execPath,
            [
                '--input-type=module',
                '--eval',
                `import { runSyncParentCli } from ${JSON.stringify(join(import.meta.dirname, '..', 'syncParentLane.ts'))};
                runSyncParentCli(['--lane', process.argv[1], '--recover-failure', process.argv[2]]).then(
                    (code) => process.exit(code),
                    (error) => { console.error(error instanceof Error ? error.message : error); process.exit(1); }
                );`,
                f.childLane,
                active.manifest.failureId,
            ],
            {
                cwd: f.primary,
                encoding: 'utf8',
                env: {
                    PATH: process.env.PATH,
                    [TRUSTED_PRIMARY_ROOT_ENV]: f.primary,
                    [TRUSTED_COMMON_DIR_ENV]: join(f.primary, '.git'),
                    [TRUSTED_GIT_PATH_ENV]: GIT_PATH,
                    [TRUSTED_GH_PATH_ENV]: '/usr/bin/false',
                    [TRUSTED_ORIGIN_COMMIT_ENV]: originCommit,
                },
            }
        );

        expect(cliResult.stderr).toBe('');
        expect(cliResult.status).toBe(0);
        expect(cliResult.stdout).toContain(
            `recovered ${active.manifest.files.length} file(s) from ${active.manifest.failureId}`
        );
        expect(cliResult.stdout).toContain('childClean=true');
        expect(existsSync(active.manifestPath)).toBe(false);
        expect(existsSync(join(active.manifest.quarantineRoot, 'manifest.json'))).toBe(true);
        expect(existsSync(join(active.manifest.quarantineRoot, 'recovery-receipt.json'))).toBe(true);

        const f2 = createCorruptableStackFixture();
        const port2 = makeShellPort(f2);
        corruptLooseObject(f2.corruptBlobPath, f2.originalBlobBytes);
        expect(() => syncParentLane(f2.descriptor, port2, f2.childLane)).toThrow(/non-conflict stack synchronization/);
        const active2 = readActiveSyncFailureManifest(f2.primary, CHILD_BRANCH)!;
        expect(
            handleSyncFailureCliGate(
                { recoverFailureId: active2.manifest.failureId },
                f2.primary,
                { path: f2.childLane, branch: CHILD_BRANCH },
                active2.manifest.descriptor,
                GIT_PATH,
                env,
                spawnCapture
            )
        ).toBe(true);
        expect(existsSync(active2.manifestPath)).toBe(false);
    });

    it('recovers cleanly from a multi-target landed-parent sync failing on mergeCommit after parent head merges', () => {
        const container = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-5684-landed-')));
        roots.push(container);
        const outside = join(container, 'outside');
        const primary = join(container, 'primary');
        const childLane = join(primary, '.agents', 'worktrees', 'fix-5684-child');
        mkdirSync(outside, { recursive: true });
        mkdirSync(primary, { recursive: true });
        runGit(primary, ['init', '-q', '-b', 'main']);
        writeFileSync(join(primary, 'base.txt'), 'base\n');
        runGit(primary, ['add', 'base.txt']);
        runGit(primary, ['commit', '-q', '-m', 'chore: base']);
        const forkHead = runGit(primary, ['rev-parse', 'HEAD']);

        runGit(primary, ['checkout', '-q', '-b', PARENT_BRANCH, forkHead]);
        writeFileSync(join(primary, 'p1.txt'), 'parent commit 1\n');
        runGit(primary, ['add', 'p1.txt']);
        runGit(primary, ['commit', '-q', '-m', 'feat: parent 1']);
        const parentHead = runGit(primary, ['rev-parse', 'HEAD']);

        runGit(primary, ['checkout', '-q', 'main']);
        writeFileSync(join(primary, 'p1.txt'), 'parent commit 1\n');
        writeFileSync(join(primary, 'a-incoming.ts'), 'export const alpha = 1;\n');
        mkdirSync(join(primary, 'nested'), { recursive: true });
        writeFileSync(join(primary, 'nested', 'b-incoming.ts'), 'export const beta = 2;\n');
        writeFileSync(join(primary, 'z-corrupt.ts'), 'export const gamma = 3;\n');
        runGit(primary, ['add', 'p1.txt', 'a-incoming.ts', 'nested/b-incoming.ts', 'z-corrupt.ts']);
        runGit(primary, ['commit', '-q', '-m', 'feat: squash landed parent']);
        const mergeCommit = runGit(primary, ['rev-parse', 'HEAD']);
        const blobOid = runGit(primary, ['rev-parse', `${mergeCommit}:z-corrupt.ts`]);
        const blobPath = looseObjectPath(primary, blobOid);
        const origBlob = readFileSync(blobPath);

        mkdirSync(dirname(childLane), { recursive: true });
        runGit(primary, [
            'worktree',
            'add',
            '--lock',
            '--reason',
            AUTHOR_LOCK_REASON,
            '-q',
            '-b',
            CHILD_BRANCH,
            childLane,
            forkHead,
        ]);
        const descriptor: LaneStack = {
            version: 1,
            childBranch: CHILD_BRANCH,
            parentBranch: PARENT_BRANCH,
            forkHead,
            parentHead: forkHead,
        };
        writeLaneStack(primary, descriptor);

        const parent: StackParent = {
            number: 77,
            branch: PARENT_BRANCH,
            headSha: parentHead,
            state: 'MERGED',
            mergeCommit,
            authorId: AUTHOR_BOT_NODE_ID,
            repository: REQUIRED_REPOSITORY,
        };
        const env = gitEnv();
        const sessionDir = join(outside, 'gh');
        mkdirSync(sessionDir, { recursive: true });
        const port = {
            ...syncParentShellPort({
                lane: childLane,
                branch: CHILD_BRANCH,
                primaryRoot: primary,
                gitPath: GIT_PATH,
                ghPath: '/usr/bin/false',
                session: { configDir: sessionDir, env: { GH_TOKEN: 'fixture-unused' }, dispose: () => undefined },
                localEnv: env,
                capture: spawnCapture,
                run: spawnRun,
            }),
            parents: () => [parent],
            fetchParent: () => undefined,
            main: () => mergeCommit,
        };

        corruptLooseObject(blobPath, origBlob);
        expect(() => syncParentLane(descriptor, port, childLane)).toThrow(/non-conflict stack synchronization/);
        const target1MergeHead = runGit(childLane, ['rev-parse', 'HEAD']);
        expect(target1MergeHead).not.toBe(forkHead);

        const active = readActiveSyncFailureManifest(primary, CHILD_BRANCH)!;
        expect(active.manifest.recoverable).toBe(true);
        expect(active.manifest.headBefore).toBe(target1MergeHead);
        expect(active.manifest.headAfter).toBe(target1MergeHead);
        expect(active.manifest.targetCommit).toBe(mergeCommit);
        expect(active.manifest.descriptor.parentPullRequest).toBe(77);
        expect(active.manifest.descriptor.parentHead).toBe(forkHead);

        const receipt = recoverNonConflictSyncFailure({
            primaryRoot: primary,
            lanePath: childLane,
            branch: CHILD_BRANCH,
            descriptor: active.manifest.descriptor,
            failureId: active.manifest.failureId,
            git: makeInspectionPort(childLane),
        });
        expect(receipt.childCleanAfterRecovery).toBe(true);
        expect(runGit(childLane, ['rev-parse', 'HEAD'])).toBe(target1MergeHead);

        restoreLooseObject(blobPath, origBlob);
        const finalHead = syncParentLane(active.manifest.descriptor, port, childLane);
        expect(port.isAncestor(parentHead, finalHead)).toBe(true);
        expect(port.isAncestor(mergeCommit, finalHead)).toBe(true);
        expect(runGit(childLane, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], false)).toBe('');
    });

    it('rejects cross-volume dev mismatch, post-recording drift (including dangling MERGE_HEAD), zero-file short-circuit, and file bounds', () => {
        const f = createCorruptableStackFixture();
        const zeroRecorded = recordNonConflictSyncFailure({
            primaryRoot: f.primary,
            lanePath: f.childLane,
            branch: CHILD_BRANCH,
            descriptor: f.descriptor,
            targetCommit: f.parentHead,
            headBefore: f.forkHead,
            error: new Error('no files materialized'),
            git: makeInspectionPort(f.childLane),
            failureId: FIXED_UUID,
        });
        expect(zeroRecorded).toBeUndefined();
        expect(readActiveSyncFailureManifest(f.primary, CHILD_BRANCH)).toBeUndefined();

        const hugeStatus = Array.from({ length: MAX_SYNC_FAILURE_FILES + 1 }, (_, i) => `?? f-${i}.txt\0`).join('');
        expect(() =>
            recordNonConflictSyncFailure({
                primaryRoot: f.primary,
                lanePath: f.childLane,
                branch: CHILD_BRANCH,
                descriptor: f.descriptor,
                targetCommit: f.parentHead,
                headBefore: f.forkHead,
                error: new Error('too many files'),
                git: {
                    head: () => f.forkHead,
                    mergeHeadPresent: () => false,
                    unmergedPaths: () => [],
                    statusZ: () => hugeStatus,
                },
                failureId: FIXED_UUID,
            })
        ).toThrow(/exceeding bound/);

        const port = makeShellPort(f);
        corruptLooseObject(f.corruptBlobPath, f.originalBlobBytes);
        expect(() => syncParentLane(f.descriptor, port, f.childLane)).toThrow(/non-conflict stack synchronization/);
        const active = readActiveSyncFailureManifest(f.primary, CHILD_BRANCH)!;
        const first = active.manifest.files[0]!;

        expect(() =>
            recoverNonConflictSyncFailure({
                primaryRoot: f.primary,
                lanePath: f.childLane,
                branch: CHILD_BRANCH,
                descriptor: active.manifest.descriptor,
                failureId: active.manifest.failureId,
                git: makeInspectionPort(f.childLane),
                quarantineDev: first.dev + 1,
            })
        ).toThrow(/quarantine volume differs from child volume/);
        expect(snapshotFile(f.childLane, first.path)).toEqual(first);

        const archiveRaceSentinel = join(active.manifest.quarantineRoot, 'manifest.json');
        expect(() =>
            recoverNonConflictSyncFailure({
                primaryRoot: f.primary,
                lanePath: f.childLane,
                branch: CHILD_BRANCH,
                descriptor: active.manifest.descriptor,
                failureId: active.manifest.failureId,
                git: makeInspectionPort(f.childLane),
                renameFile: (from, to) => {
                    renameSync(from, to);
                    writeFileSync(archiveRaceSentinel, 'sentinel');
                },
            })
        ).toThrow(/archive path already exists|EEXIST/);
        expect(readFileSync(archiveRaceSentinel, 'utf8')).toBe('sentinel');
        unlinkSync(archiveRaceSentinel);

        const fSwap = createCorruptableStackFixture();
        const portSwap = makeShellPort(fSwap);
        corruptLooseObject(fSwap.corruptBlobPath, fSwap.originalBlobBytes);
        expect(() => syncParentLane(fSwap.descriptor, portSwap, fSwap.childLane)).toThrow(
            /non-conflict stack synchronization/
        );
        const activeSwap = readActiveSyncFailureManifest(fSwap.primary, CHILD_BRANCH)!;
        const outsideSwap = join(fSwap.outside, 'swap-target');
        mkdirSync(outsideSwap, { recursive: true });
        let statusCalls = 0;
        const baseGitSwap = makeInspectionPort(fSwap.childLane);
        expect(() =>
            recoverNonConflictSyncFailure({
                primaryRoot: fSwap.primary,
                lanePath: fSwap.childLane,
                branch: CHILD_BRANCH,
                descriptor: activeSwap.manifest.descriptor,
                failureId: activeSwap.manifest.failureId,
                git: {
                    ...baseGitSwap,
                    statusZ: () => {
                        statusCalls += 1;
                        if (statusCalls === 2) {
                            rmSync(activeSwap.manifest.quarantineRoot, { recursive: true, force: true });
                            symlinkSync(outsideSwap, activeSwap.manifest.quarantineRoot);
                        }
                        return baseGitSwap.statusZ();
                    },
                },
            })
        ).toThrow(/contains symlink/);
        expect(existsSync(join(outsideSwap, 'recovery-receipt.json'))).toBe(false);
        expect(existsSync(join(outsideSwap, 'manifest.json'))).toBe(false);

        const fDel = createCorruptableStackFixture();
        const portDel = makeShellPort(fDel);
        corruptLooseObject(fDel.corruptBlobPath, fDel.originalBlobBytes);
        expect(() => syncParentLane(fDel.descriptor, portDel, fDel.childLane)).toThrow(
            /non-conflict stack synchronization/
        );
        const activeDel = readActiveSyncFailureManifest(fDel.primary, CHILD_BRANCH)!;
        let delCalls = 0;
        const baseGitDel = makeInspectionPort(fDel.childLane);
        expect(() =>
            recoverNonConflictSyncFailure({
                primaryRoot: fDel.primary,
                lanePath: fDel.childLane,
                branch: CHILD_BRANCH,
                descriptor: activeDel.manifest.descriptor,
                failureId: activeDel.manifest.failureId,
                git: {
                    ...baseGitDel,
                    statusZ: () => {
                        delCalls += 1;
                        if (delCalls === 2) {
                            rmSync(activeDel.manifest.quarantineRoot, { recursive: true, force: true });
                        }
                        return baseGitDel.statusZ();
                    },
                },
            })
        ).toThrow(/quarantine directory missing or invalid/);
        expect(existsSync(activeDel.manifestPath)).toBe(true);
        expect(existsSync(activeDel.manifest.quarantineRoot)).toBe(false);

        const fTracked = createCorruptableStackFixture();
        const portTracked = makeShellPort(fTracked);
        corruptLooseObject(fTracked.corruptBlobPath, fTracked.originalBlobBytes);
        expect(() => syncParentLane(fTracked.descriptor, portTracked, fTracked.childLane)).toThrow(
            /non-conflict stack synchronization/
        );
        const activeTracked = readActiveSyncFailureManifest(fTracked.primary, CHILD_BRANCH)!;
        let trackedCalls = 0;
        const baseGitTracked = makeInspectionPort(fTracked.childLane);
        expect(() =>
            recoverNonConflictSyncFailure({
                primaryRoot: fTracked.primary,
                lanePath: fTracked.childLane,
                branch: CHILD_BRANCH,
                descriptor: activeTracked.manifest.descriptor,
                failureId: activeTracked.manifest.failureId,
                git: {
                    ...baseGitTracked,
                    statusZ: () => {
                        trackedCalls += 1;
                        if (trackedCalls === 2) {
                            return ' M base.txt\0';
                        }
                        return baseGitTracked.statusZ();
                    },
                },
            })
        ).toThrow(/tracked or staged changes/);
        expect(existsSync(activeTracked.manifestPath)).toBe(true);

        const mergeHeadPath = runGit(f.childLane, ['rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD']);
        symlinkSync(join(f.outside, 'missing-target'), mergeHeadPath);
        expect(() =>
            recoverNonConflictSyncFailure({
                primaryRoot: f.primary,
                lanePath: f.childLane,
                branch: CHILD_BRANCH,
                descriptor: active.manifest.descriptor,
                failureId: active.manifest.failureId,
                git: makeInspectionPort(f.childLane),
            })
        ).toThrow(/MERGE_HEAD present/);
        unlinkSync(mergeHeadPath);

        writeFileSync(join(f.childLane, 'base.txt'), 'drifted tracked edit\n');
        expect(() =>
            recoverNonConflictSyncFailure({
                primaryRoot: f.primary,
                lanePath: f.childLane,
                branch: CHILD_BRANCH,
                descriptor: active.manifest.descriptor,
                failureId: active.manifest.failureId,
                git: makeInspectionPort(f.childLane),
            })
        ).toThrow(/tracked or staged changes/);
        runGit(f.childLane, ['checkout', '-q', '--', 'base.txt']);

        expect(() =>
            recoverNonConflictSyncFailure({
                primaryRoot: f.primary,
                lanePath: f.childLane,
                branch: CHILD_BRANCH,
                descriptor: active.manifest.descriptor,
                failureId: active.manifest.failureId,
                git: { ...makeInspectionPort(f.childLane), head: () => '0'.repeat(40) },
            })
        ).toThrow(/HEAD changed/);
    });

    it('records symlinks and symlinked ancestors as non-recoverable and refuses symlink swaps during recovery', () => {
        const f = createCorruptableStackFixture();
        const externalSecret = join(f.outside, 'secret.txt');
        writeFileSync(externalSecret, 'outside-secret\n');
        const externalDir = join(f.outside, 'ext-dir');
        mkdirSync(externalDir, { recursive: true });
        writeFileSync(join(externalDir, 'inside.txt'), 'outside-dir-file\n');

        symlinkSync(externalSecret, join(f.childLane, 'escape-leaf'));
        symlinkSync(externalDir, join(f.childLane, 'escape-dir'));

        const recorded = recordNonConflictSyncFailure({
            primaryRoot: f.primary,
            lanePath: f.childLane,
            branch: CHILD_BRANCH,
            descriptor: f.descriptor,
            targetCommit: f.parentHead,
            headBefore: f.forkHead,
            error: new Error('object read failed'),
            git: makeInspectionPort(f.childLane),
            failureId: FIXED_UUID,
        });

        expect(recorded?.manifest.recoverable).toBe(false);
        expect(recorded?.manifest.nonRecoverableEntries).toEqual([
            { path: 'escape-dir', status: '??', reason: 'symlink' },
            { path: 'escape-leaf', status: '??', reason: 'symlink' },
        ]);
        expect(() =>
            recoverNonConflictSyncFailure({
                primaryRoot: f.primary,
                lanePath: f.childLane,
                branch: CHILD_BRANCH,
                descriptor: f.descriptor,
                failureId: FIXED_UUID,
                git: makeInspectionPort(f.childLane),
            })
        ).toThrow(/not recoverable/);
        expect(readFileSync(externalSecret, 'utf8')).toBe('outside-secret\n');

        const f2 = createCorruptableStackFixture();
        const port2 = makeShellPort(f2);
        corruptLooseObject(f2.corruptBlobPath, f2.originalBlobBytes);
        expect(() => syncParentLane(f2.descriptor, port2, f2.childLane)).toThrow(/non-conflict stack synchronization/);
        const active2 = readActiveSyncFailureManifest(f2.primary, CHILD_BRANCH)!;
        const outsideTarget = join(f2.outside, 'do-not-touch.ts');
        writeFileSync(outsideTarget, 'external\n');

        rmSync(join(f2.childLane, 'a-incoming.ts'));
        symlinkSync(outsideTarget, join(f2.childLane, 'a-incoming.ts'));
        expect(() =>
            recoverNonConflictSyncFailure({
                primaryRoot: f2.primary,
                lanePath: f2.childLane,
                branch: CHILD_BRANCH,
                descriptor: active2.manifest.descriptor,
                failureId: active2.manifest.failureId,
                git: makeInspectionPort(f2.childLane),
            })
        ).toThrow(/source symlink/);
        expect(readFileSync(outsideTarget, 'utf8')).toBe('external\n');

        const f3 = createCorruptableStackFixture();
        const port3 = makeShellPort(f3);
        corruptLooseObject(f3.corruptBlobPath, f3.originalBlobBytes);
        expect(() => syncParentLane(f3.descriptor, port3, f3.childLane)).toThrow(/non-conflict stack synchronization/);
        const active3 = readActiveSyncFailureManifest(f3.primary, CHILD_BRANCH)!;
        rmSync(join(f3.childLane, 'nested'), { recursive: true, force: true });
        symlinkSync(f3.outside, join(f3.childLane, 'nested'));
        expect(() =>
            recoverNonConflictSyncFailure({
                primaryRoot: f3.primary,
                lanePath: f3.childLane,
                branch: CHILD_BRANCH,
                descriptor: active3.manifest.descriptor,
                failureId: active3.manifest.failureId,
                git: makeInspectionPort(f3.childLane),
            })
        ).toThrow(/symlink-ancestor/);
    });

    it('marks MERGE_HEAD present, tracked/staged changes, and changed HEAD as non-recoverable', () => {
        const f = createCorruptableStackFixture();
        writeFileSync(join(f.childLane, 'base.txt'), 'tracked modification\n');
        const gitPath = runGit(f.childLane, ['rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD']);
        writeFileSync(gitPath, `${f.parentHead}\n`);

        const recorded = recordNonConflictSyncFailure({
            primaryRoot: f.primary,
            lanePath: f.childLane,
            branch: CHILD_BRANCH,
            descriptor: f.descriptor,
            targetCommit: f.parentHead,
            headBefore: '0'.repeat(40),
            error: new Error('mid-merge fault'),
            git: makeInspectionPort(f.childLane),
            failureId: SECOND_UUID,
        });

        expect(recorded?.manifest.recoverable).toBe(false);
        expect(recorded?.manifest.headUnchanged).toBe(false);
        expect(recorded?.manifest.mergeHeadPresent).toBe(true);
        expect(recorded?.manifest.nonRecoverableEntries).toEqual([
            { path: 'base.txt', status: ' M', reason: 'tracked-or-staged-change' },
        ]);
        expect(() =>
            recoverNonConflictSyncFailure({
                primaryRoot: f.primary,
                lanePath: f.childLane,
                branch: CHILD_BRANCH,
                descriptor: f.descriptor,
                failureId: SECOND_UUID,
                git: makeInspectionPort(f.childLane),
            })
        ).toThrow(/not recoverable/);
    });

    it('preserves genuine merge conflict handling without writing a sync-failure manifest', () => {
        const f = createCorruptableStackFixture();
        writeFileSync(join(f.childLane, 'a-incoming.ts'), 'export const alpha = 999;\n');
        runGit(f.childLane, ['add', 'a-incoming.ts']);
        runGit(f.childLane, ['commit', '-q', '-m', 'fix: conflicting child edit']);

        const port = makeShellPort(f);
        expect(() => syncParentLane(f.descriptor, port, f.childLane)).toThrow(/stack synchronization conflict/);
        expect(readActiveSyncFailureManifest(f.primary, CHILD_BRANCH)).toBeUndefined();
    });

    it('parses porcelain v1 -z strictly and validates CLI args, manifest invariants, and symlinked manifests', () => {
        expect(parsePorcelainStatusZ('')).toEqual([]);
        expect(
            parsePorcelainStatusZ(
                ' M lead space.ts\0R  new path.ts\0old path.ts\0C  copy.ts\0orig.ts\0?? untracked file.ts\0'
            )
        ).toEqual([
            { status: 'C ', path: 'copy.ts' },
            { status: ' M', path: 'lead space.ts' },
            { status: 'R ', path: 'new path.ts' },
            { status: '??', path: 'untracked file.ts' },
        ]);
        expect(() => parsePorcelainStatusZ('?? missing-nul')).toThrow(/truncated/);
        expect(() => parsePorcelainStatusZ('R  only-new.ts\0')).toThrow(/missing original path/);
        expect(() => parsePorcelainStatusZ('R  new.ts\0\0')).toThrow(/missing original path/);
        expect(validateRelativeSegments('.git/config')).toBeUndefined();
        expect(validateRelativeSegments('.GIT/config')).toBeUndefined();
        expect(validateRelativeSegments('nested/..')).toBeUndefined();
        expect(validateRelativeSegments('nested\\file.ts')).toBeUndefined();
        const fProbe = createCorruptableStackFixture();
        expect(probePathWithoutSymlinks(fProbe.childLane, '.GIT/HEAD')).toEqual({
            kind: 'non-recoverable',
            reason: 'unsafe-path',
        });

        expect(parseSyncParentArgs(['--lane', '/abs/child', '--recover-failure', FIXED_UUID])).toEqual({
            lane: '/abs/child',
            recoverFailureId: FIXED_UUID,
        });
        expect(() => parseSyncParentArgs(['--lane', '/abs/child', '--recover-failure', 'NOT-A-UUID'])).toThrow(
            /usage:/
        );
        expect(() => parseSyncParentArgs(['--lane', '/abs/child', '--recover-failure', FIXED_UUID, '--extra'])).toThrow(
            /usage:/
        );

        const f = createCorruptableStackFixture();
        const manifestPath = syncFailureManifestPath(f.primary, CHILD_BRANCH);
        mkdirSync(dirname(manifestPath), { recursive: true });
        const decoy = join(f.outside, 'decoy.json');
        writeFileSync(decoy, '{}');
        symlinkSync(decoy, manifestPath);
        expect(() => readActiveSyncFailureManifest(f.primary, CHILD_BRANCH)).toThrow(/symlink/);

        expect(() =>
            parseSyncFailureManifest({
                version: 1,
                failureId: FIXED_UUID,
                recordedAt: '2026-12-25T00:00:00.000Z',
                branch: CHILD_BRANCH,
                laneRealPath: f.childLane,
                descriptor: f.descriptor,
                targetCommit: f.parentHead,
                headBefore: f.forkHead,
                headAfter: f.forkHead,
                headUnchanged: true,
                mergeHeadPresent: true,
                unmergedPaths: [],
                errorMessage: 'bad',
                quarantineRoot: join(f.primary, '.agents', 'lane-stacks', 'q'),
                recoverable: true,
                files: [
                    {
                        path: 'a.ts',
                        dev: 1,
                        ino: 2,
                        mode: 0o100644,
                        size: 1,
                        sha256: 'a'.repeat(64),
                    },
                ],
                nonRecoverableEntries: [],
            })
        ).toThrow(/recoverable invariant mismatch/);
    });
});
