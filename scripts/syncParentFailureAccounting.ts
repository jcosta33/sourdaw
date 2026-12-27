import { createHash, randomUUID } from 'node:crypto';
import {
    closeSync,
    constants,
    fstatSync,
    linkSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    readSync,
    realpathSync,
    renameSync,
    unlinkSync,
    writeFileSync,
    type Stats,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

import { fail } from './prContract.ts';
import {
    assertExistingReceiptMatchesManifest,
    assertFailureId,
    assertRecoveryState,
    buildRecoveryReceipt,
    buildSyncFailureManifest,
    compareCodeUnits,
    createSyncFailureInspectionPort,
    formatActiveSyncFailureRefusal,
    isUnsafeSegment,
    MAX_SYNC_FAILURE_FILES,
    MAX_SYNC_FAILURE_MANIFEST_BYTES,
    parseAndMatchRecoveryReceipt,
    parsePorcelainStatusZ,
    parseSyncFailureManifest,
    sameFileIdentity,
    syncFailureManifestPath,
    syncFailureQuarantineRoot,
    validateRelativeSegments,
    verifyRecoveryManifestIdentity,
    type FileInspectionResult,
    type PathProbeResult,
    type RecordedSyncFailure,
    type SyncFailureFileRecord,
    type SyncFailureManifest,
    type SyncFailureNonRecoverableEntry,
    type SyncFailurePortHooks,
    type SyncFailureRecordInput,
    type SyncFailureRecoverInput,
    type SyncFailureRecoveryReceipt,
} from './syncParentFailureManifest.ts';

import type { LaneStack } from './stackedLanes.ts';

const SAFE_READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const isRegular = (s: Stats | undefined): boolean => s !== undefined && s.isFile() && !s.isSymbolicLink();
const isRealDir = (s: Stats | undefined): boolean => s !== undefined && s.isDirectory() && !s.isSymbolicLink();

const errnoCode = (e: unknown): string | undefined =>
    e instanceof Error && 'code' in e && typeof e.code === 'string' ? e.code : undefined;

function lstatOrAbsent(path: string): Stats | undefined {
    try {
        return lstatSync(path);
    } catch (error) {
        if (errnoCode(error) === 'ENOENT') {
            return undefined;
        }
        throw error;
    }
}

export function probePathWithoutSymlinks(rootReal: string, relPath: string): PathProbeResult {
    const segments = validateRelativeSegments(relPath);
    if (segments === undefined) {
        return { kind: 'non-recoverable', reason: 'unsafe-path' };
    }
    let current = rootReal;
    for (const segment of segments.slice(0, -1)) {
        current = join(current, segment);
        const stat = lstatOrAbsent(current);
        if (stat === undefined) {
            return { kind: 'absent' };
        }
        if (!isRealDir(stat)) {
            return { kind: 'non-recoverable', reason: stat.isSymbolicLink() ? 'symlink-ancestor' : 'non-regular-file' };
        }
    }
    const leaf = join(current, segments.at(-1) ?? '');
    const stat = lstatOrAbsent(leaf);
    if (stat === undefined) {
        return { kind: 'absent' };
    }
    if (!isRegular(stat)) {
        return { kind: 'non-recoverable', reason: stat.isSymbolicLink() ? 'symlink' : 'non-regular-file' };
    }
    const parentReal = realpathSync(dirname(leaf));
    if (parentReal !== rootReal && !parentReal.startsWith(`${rootReal}${sep}`)) {
        return { kind: 'non-recoverable', reason: 'symlink-ancestor' };
    }
    return { kind: 'file', absPath: leaf, stat };
}

function openNoFollow(absPath: string): number | undefined {
    try {
        return openSync(absPath, SAFE_READ_FLAGS);
    } catch (error) {
        if (errnoCode(error) === 'ELOOP') {
            return undefined;
        }
        throw error;
    }
}

function readFd(fd: number, onChunk: (chunk: Buffer, total: number) => void): number {
    const buffer = Buffer.alloc(65_536);
    let total = 0;
    for (let n = readSync(fd, buffer, 0, 65_536, null); n > 0; n = readSync(fd, buffer, 0, 65_536, null)) {
        total += n;
        onChunk(buffer.subarray(0, n), total);
    }
    return total;
}

function hashOpenedFile(absPath: string, expected: Stats, relPath: string): FileInspectionResult {
    const fd = openNoFollow(absPath);
    if (fd === undefined) {
        return { kind: 'non-recoverable', reason: 'symlink' };
    }
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) {
            return { kind: 'non-recoverable', reason: 'non-regular-file' };
        }
        if (
            stat.dev !== expected.dev ||
            stat.ino !== expected.ino ||
            stat.mode !== expected.mode ||
            stat.size !== expected.size
        ) {
            return { kind: 'non-recoverable', reason: 'stat-mismatch' };
        }
        const hash = createHash('sha256');
        if (readFd(fd, (chunk) => hash.update(chunk)) !== stat.size) {
            return { kind: 'non-recoverable', reason: 'stat-mismatch' };
        }
        return {
            kind: 'file',
            record: {
                path: relPath,
                dev: stat.dev,
                ino: stat.ino,
                mode: stat.mode,
                size: stat.size,
                sha256: hash.digest('hex'),
            },
        };
    } finally {
        closeSync(fd);
    }
}

export function inspectChildRegularFile(rootReal: string, relPath: string): FileInspectionResult {
    const trailingSlash = relPath.endsWith('/');
    const probe = probePathWithoutSymlinks(rootReal, trailingSlash ? relPath.slice(0, -1) : relPath);
    if (probe.kind !== 'file') {
        return probe.kind === 'absent' ? { kind: 'non-recoverable', reason: 'stat-mismatch' } : probe;
    }
    if (trailingSlash) {
        return { kind: 'non-recoverable', reason: 'non-regular-file' };
    }
    return hashOpenedFile(probe.absPath, probe.stat, relPath);
}

function verifyPrimaryPath(
    primaryRoot: string,
    target: string,
    mode: 'file' | 'absent-or-file' | 'absent-or-dir'
): string {
    const rootReal = realpathSync(primaryRoot);
    const prefixes = [primaryRoot, rootReal].map((prefix) => (prefix.endsWith(sep) ? prefix.slice(0, -1) : prefix));
    const base = prefixes.find((prefix) => target.startsWith(`${prefix}${sep}`));
    if (base === undefined) {
        fail(`sync failure storage path escapes primary root: ${target}`);
    }
    const segments = relative(base, target).split(sep);
    if (segments.length === 0 || segments.some((segment) => isUnsafeSegment(segment))) {
        fail(`unsafe sync failure storage path: ${target}`);
    }
    let current = rootReal;
    for (let index = 0; index < segments.length; index += 1) {
        current = join(current, segments[index] ?? '');
        const stat = lstatOrAbsent(current);
        if (stat === undefined) {
            if (mode !== 'file') {
                return join(rootReal, ...segments);
            }
            fail(`sync failure storage path is missing: ${current}`);
        }
        if (stat.isSymbolicLink()) {
            fail(`sync failure storage path contains symlink: ${current}`);
        }
        const expectDir = index < segments.length - 1 || mode === 'absent-or-dir';
        if ((expectDir && !stat.isDirectory()) || (!expectDir && !stat.isFile())) {
            fail(`sync failure storage path has invalid type: ${current}`);
        }
    }
    return current;
}

function ensureDirNoSymlinks(rootReal: string, relDir: string): void {
    if (relDir === '.' || relDir === '') {
        return;
    }
    const segments = validateRelativeSegments(relDir);
    if (segments === undefined) {
        fail(`unsafe quarantine directory path: ${relDir}`);
    }
    let current = rootReal;
    for (const segment of segments) {
        current = join(current, segment);
        let stat = lstatOrAbsent(current);
        if (stat === undefined) {
            mkdirSync(current, { mode: 0o700 });
            stat = lstatOrAbsent(current);
        }
        if (!isRealDir(stat)) {
            fail(`quarantine directory contains symlink or non-directory: ${current}`);
        }
    }
}

function writeExclusiveAtomic(path: string, raw: string, allowIdentical: boolean): void {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${randomUUID()}.tmp`;
    writeFileSync(temporary, raw, { flag: 'wx', mode: 0o600 });
    try {
        linkSync(temporary, path);
    } catch (error) {
        if (!allowIdentical || errnoCode(error) !== 'EEXIST') {
            throw error;
        }
        if (!isRegular(lstatSync(path)) || readFileSync(path, 'utf8') !== raw) {
            throw error;
        }
    } finally {
        if (lstatOrAbsent(temporary) !== undefined) {
            unlinkSync(temporary);
        }
    }
}

export function installExclusiveJson(path: string, value: unknown): void {
    writeExclusiveAtomic(path, `${JSON.stringify(value, null, 2)}\n`, true);
}

function readBoundedRegularJson(primaryRoot: string, path: string): unknown {
    const verified = verifyPrimaryPath(primaryRoot, path, 'file');
    const fd = openNoFollow(verified);
    if (fd === undefined) {
        fail(`sync failure storage path is a symlink: ${verified}`);
    }
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > MAX_SYNC_FAILURE_MANIFEST_BYTES) {
            fail(`sync failure manifest invalid or exceeds ${MAX_SYNC_FAILURE_MANIFEST_BYTES} bytes`);
        }
        const chunks: Buffer[] = [];
        const total = readFd(fd, (chunk, seen) => {
            if (seen > MAX_SYNC_FAILURE_MANIFEST_BYTES) {
                fail(`sync failure manifest exceeds ${MAX_SYNC_FAILURE_MANIFEST_BYTES} bytes`);
            }
            chunks.push(Buffer.from(chunk));
        });
        return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
    } finally {
        closeSync(fd);
    }
}

export function readActiveSyncFailureManifest(primaryRoot: string, branch: string): RecordedSyncFailure | undefined {
    const manifestPath = syncFailureManifestPath(primaryRoot, branch);
    const verified = verifyPrimaryPath(primaryRoot, manifestPath, 'absent-or-file');
    if (lstatOrAbsent(verified) === undefined) {
        return undefined;
    }
    const manifest = parseSyncFailureManifest(readBoundedRegularJson(primaryRoot, verified));
    if (manifest.branch !== branch) {
        fail('sync failure manifest belongs to another branch');
    }
    return { manifestPath: verified, manifest };
}

function classifyStatusEntries(
    laneRealPath: string,
    statusEntries: readonly { status: string; path: string }[]
): { files: SyncFailureFileRecord[]; nonRecoverableEntries: SyncFailureNonRecoverableEntry[] } {
    const files: SyncFailureFileRecord[] = [];
    const nonRecoverableEntries: SyncFailureNonRecoverableEntry[] = [];
    const seen = new Set<string>();
    for (const entry of statusEntries) {
        if (seen.has(entry.path)) {
            fail(`duplicate git status path during failure accounting: ${entry.path}`);
        }
        seen.add(entry.path);
        const inspected = entry.status !== '??' ? undefined : inspectChildRegularFile(laneRealPath, entry.path);
        if (inspected?.kind === 'file') {
            files.push(inspected.record);
        } else {
            nonRecoverableEntries.push({
                path: entry.path,
                status: entry.status,
                reason: inspected === undefined ? 'tracked-or-staged-change' : inspected.reason,
            });
        }
    }
    files.sort((left, right) => compareCodeUnits(left.path, right.path));
    nonRecoverableEntries.sort((left, right) => compareCodeUnits(left.path, right.path));
    return { files, nonRecoverableEntries };
}

export function recordNonConflictSyncFailure(input: SyncFailureRecordInput): RecordedSyncFailure | undefined {
    assertNoActiveSyncFailure(input.primaryRoot, input.branch, input.lanePath);
    const headAfter = input.git.head();
    const mergeHeadPresent = input.git.mergeHeadPresent();
    const unmergedPaths = [...new Set(input.git.unmergedPaths())].sort(compareCodeUnits);
    const statusEntries = parsePorcelainStatusZ(input.git.statusZ());
    if (
        statusEntries.length === 0 &&
        headAfter === input.headBefore &&
        !mergeHeadPresent &&
        unmergedPaths.length === 0
    ) {
        return undefined;
    }
    if (statusEntries.length > MAX_SYNC_FAILURE_FILES) {
        fail(
            `non-conflict stack synchronization failure left ${statusEntries.length} status entries, exceeding bound ${MAX_SYNC_FAILURE_FILES}; refusing to modify or delete files`
        );
    }
    const primaryReal = realpathSync(input.primaryRoot);
    const laneRealPath = realpathSync(input.lanePath);
    const { files, nonRecoverableEntries } = classifyStatusEntries(laneRealPath, statusEntries);
    const failureId = input.failureId ?? randomUUID();
    const manifest = buildSyncFailureManifest({
        failureId,
        recordedAt: (input.now ?? (() => new Date()))().toISOString(),
        branch: input.branch,
        laneRealPath,
        descriptor: input.descriptor,
        targetCommit: input.targetCommit,
        headBefore: input.headBefore,
        headAfter,
        mergeHeadPresent,
        unmergedPaths,
        error: input.error,
        quarantineRoot: syncFailureQuarantineRoot(primaryReal, input.branch, failureId),
        files,
        nonRecoverableEntries,
    });
    const manifestPath = syncFailureManifestPath(primaryReal, input.branch);
    const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
    if (Buffer.byteLength(serialized, 'utf8') > MAX_SYNC_FAILURE_MANIFEST_BYTES) {
        fail(`sync failure manifest exceeds ${MAX_SYNC_FAILURE_MANIFEST_BYTES} bytes`);
    }
    const verifiedPath = verifyPrimaryPath(primaryReal, manifestPath, 'absent-or-file');
    ensureDirNoSymlinks(primaryReal, relative(primaryReal, dirname(verifiedPath)).split(sep).join('/'));
    writeExclusiveAtomic(verifiedPath, serialized, false);
    return { manifestPath, manifest };
}

export function assertNoActiveSyncFailure(primaryRoot: string, branch: string, lanePath: string): void {
    const active = readActiveSyncFailureManifest(primaryRoot, branch);
    if (active !== undefined) {
        fail(formatActiveSyncFailureRefusal(active.manifestPath, active.manifest, lanePath));
    }
}

function planMoves(
    manifest: SyncFailureManifest,
    laneReal: string,
    quarantineFiles: string,
    quarantineDev: number
): SyncFailureFileRecord[] {
    const pending: SyncFailureFileRecord[] = [];
    for (const entry of manifest.files) {
        const source = probePathWithoutSymlinks(laneReal, entry.path);
        const dest = probePathWithoutSymlinks(quarantineFiles, entry.path);
        if (source.kind === 'non-recoverable') {
            fail(`refusing recovery for ${entry.path}: source ${source.reason}`);
        }
        if (dest.kind === 'non-recoverable') {
            fail(`refusing recovery for ${entry.path}: quarantine ${dest.reason}`);
        }
        if (source.kind === dest.kind) {
            const detail =
                source.kind === 'file'
                    ? 'both source and quarantine copy exist'
                    : 'accounted file is missing from child and quarantine';
            fail(`refusing recovery for ${entry.path}: ${detail}`);
        }
        if (source.kind === 'file') {
            assertFileMatch(laneReal, entry, 'source');
            if (entry.dev !== quarantineDev) {
                fail(`refusing recovery for ${entry.path}: quarantine volume differs from child volume`);
            }
            pending.push(entry);
            continue;
        }
        assertFileMatch(quarantineFiles, entry, 'quarantined copy');
    }
    return pending;
}

function executeMoves(
    pending: readonly SyncFailureFileRecord[],
    laneReal: string,
    quarantineFiles: string,
    renameFile: (from: string, to: string) => void
): void {
    for (const entry of pending) {
        ensureDirNoSymlinks(quarantineFiles, dirname(entry.path));
        const before = inspectChildRegularFile(laneReal, entry.path);
        if (
            before.kind !== 'file' ||
            !sameFileIdentity(before.record, entry) ||
            probePathWithoutSymlinks(quarantineFiles, entry.path).kind !== 'absent'
        ) {
            fail(`refusing move for ${entry.path}: source identity or destination state changed before rename`);
        }
        renameFile(join(laneReal, ...entry.path.split('/')), join(quarantineFiles, ...entry.path.split('/')));
        const after = inspectChildRegularFile(quarantineFiles, entry.path);
        if (
            probePathWithoutSymlinks(laneReal, entry.path).kind !== 'absent' ||
            after.kind !== 'file' ||
            !sameFileIdentity(after.record, entry)
        ) {
            fail(`post-move verification failed for ${entry.path}`);
        }
    }
}

function resolveArchiveAction(
    manifestPath: string,
    archive: string,
    hadExistingReceipt: boolean
): 'link' | 'already-linked' {
    const aStat = lstatOrAbsent(archive);
    if (aStat === undefined) {
        return 'link';
    }
    const mStat = lstatOrAbsent(manifestPath);
    if (
        hadExistingReceipt &&
        isRegular(aStat) &&
        mStat !== undefined &&
        isRegular(mStat) &&
        mStat.dev === aStat.dev &&
        mStat.ino === aStat.ino
    ) {
        return 'already-linked';
    }
    return fail(`sync failure archive path already exists: ${archive}`);
}

function assertRealDirectory(path: string): void {
    if (!isRealDir(lstatOrAbsent(path))) {
        fail(`quarantine directory missing or invalid: ${path}`);
    }
}

function assertFileMatch(root: string, entry: SyncFailureFileRecord, label: string): void {
    const inspected = inspectChildRegularFile(root, entry.path);
    if (inspected.kind !== 'file' || !sameFileIdentity(inspected.record, entry)) {
        fail(`refusing recovery for ${entry.path}: ${label} identity or content changed`);
    }
}

function finalizeRecovery(
    primaryReal: string,
    manifestPath: string,
    manifest: SyncFailureManifest,
    candidate: SyncFailureRecoveryReceipt,
    hadExistingReceipt: boolean
): SyncFailureRecoveryReceipt {
    const finalQRoot = verifyPrimaryPath(primaryReal, manifest.quarantineRoot, 'absent-or-dir');
    assertRealDirectory(finalQRoot);
    assertRealDirectory(verifyPrimaryPath(primaryReal, join(finalQRoot, 'files'), 'absent-or-dir'));
    const finalManifestPath = verifyPrimaryPath(primaryReal, manifestPath, 'file');
    const finalArchive = verifyPrimaryPath(primaryReal, join(finalQRoot, 'manifest.json'), 'absent-or-file');
    const archiveAction = resolveArchiveAction(finalManifestPath, finalArchive, hadExistingReceipt);
    const finalReceiptPath = verifyPrimaryPath(
        primaryReal,
        join(finalQRoot, 'recovery-receipt.json'),
        'absent-or-file'
    );
    let receipt = candidate;
    if (hadExistingReceipt || lstatOrAbsent(finalReceiptPath) !== undefined) {
        receipt = parseAndMatchRecoveryReceipt(
            readBoundedRegularJson(primaryReal, finalReceiptPath),
            manifest,
            candidate
        );
    } else {
        const raw = `${JSON.stringify(candidate, null, 2)}\n`;
        if (Buffer.byteLength(raw, 'utf8') > MAX_SYNC_FAILURE_MANIFEST_BYTES) {
            fail(`sync failure recovery receipt exceeds ${MAX_SYNC_FAILURE_MANIFEST_BYTES} bytes`);
        }
        writeExclusiveAtomic(finalReceiptPath, raw, false);
    }
    if (archiveAction === 'link') {
        linkSync(finalManifestPath, finalArchive);
    }
    unlinkSync(finalManifestPath);
    return receipt;
}

export function recoverNonConflictSyncFailure(input: SyncFailureRecoverInput): SyncFailureRecoveryReceipt {
    assertFailureId(input.failureId);
    const active = readActiveSyncFailureManifest(input.primaryRoot, input.branch);
    if (active === undefined) {
        fail(`no active sync failure manifest for ${input.branch}`);
    }
    const { manifestPath, manifest } = active;
    const primaryReal = realpathSync(input.primaryRoot);
    const laneReal = realpathSync(input.lanePath);
    const expectedQ = syncFailureQuarantineRoot(primaryReal, input.branch, input.failureId);
    verifyRecoveryManifestIdentity(manifest, input.failureId, input.branch, laneReal, input.descriptor, expectedQ);
    assertRecoveryState(manifest, input.git);
    const verifiedManifestPath = verifyPrimaryPath(primaryReal, manifestPath, 'file');
    const qRoot = verifyPrimaryPath(primaryReal, manifest.quarantineRoot, 'absent-or-dir');
    const receiptPath = verifyPrimaryPath(primaryReal, join(qRoot, 'recovery-receipt.json'), 'absent-or-file');
    const hadExistingReceipt = lstatOrAbsent(receiptPath) !== undefined;
    if (hadExistingReceipt) {
        assertExistingReceiptMatchesManifest(readBoundedRegularJson(primaryReal, receiptPath), manifest, laneReal);
    }
    const archivePath = verifyPrimaryPath(primaryReal, join(qRoot, 'manifest.json'), 'absent-or-file');
    resolveArchiveAction(verifiedManifestPath, archivePath, hadExistingReceipt);
    const qFiles = join(qRoot, 'files');
    verifyPrimaryPath(primaryReal, qFiles, 'absent-or-dir');
    ensureDirNoSymlinks(primaryReal, relative(primaryReal, qFiles).split(sep).join('/'));
    executeMoves(
        planMoves(manifest, laneReal, qFiles, input.quarantineDev ?? lstatSync(qFiles).dev),
        laneReal,
        qFiles,
        input.renameFile ?? renameSync
    );
    const { head: headAfter, status: remaining } = assertRecoveryState(manifest, input.git);
    const accounted = new Set(manifest.files.map((e) => e.path));
    const leftover = remaining.find((e) => accounted.has(e.path));
    if (leftover !== undefined) {
        fail(`unexpected child status after recovery: ${leftover.path}`);
    }
    const candidate = buildRecoveryReceipt(
        manifest,
        laneReal,
        headAfter,
        remaining,
        (input.now ?? (() => new Date()))().toISOString()
    );
    return finalizeRecovery(primaryReal, manifestPath, manifest, candidate, hadExistingReceipt);
}

const inspectionPortFor = (local: (a: string[]) => string, localRaw: (a: string[]) => string) =>
    createSyncFailureInspectionPort({ local, localRaw, exists: (path) => lstatOrAbsent(path) !== undefined });

export function createSyncFailureShellHooks(input: {
    primaryRoot: string;
    lane: string;
    branch: string;
    local: (args: string[]) => string;
    localRaw: (args: string[]) => string;
}): Required<SyncFailurePortHooks> {
    const git = inspectionPortFor(input.local, input.localRaw);
    return {
        activeFailure: () => readActiveSyncFailureManifest(input.primaryRoot, input.branch),
        accountNonConflictFailure: (f) =>
            recordNonConflictSyncFailure({
                primaryRoot: input.primaryRoot,
                lanePath: input.lane,
                branch: input.branch,
                descriptor: f.descriptor,
                targetCommit: f.target,
                headBefore: f.headBefore,
                error: f.error,
                git,
            }),
    };
}

export function handleSyncFailureCliGate(
    input: { recoverFailureId?: string; admission?: unknown },
    primaryRoot: string,
    lane: { path: string; branch: string },
    descriptor: LaneStack | undefined,
    gitPath: string,
    env: NodeJS.ProcessEnv,
    capture: (cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; trim?: boolean }) => string
): boolean {
    const local = (args: string[]) => capture(gitPath, args, { cwd: lane.path, env });
    const localRaw = (args: string[]) => capture(gitPath, args, { cwd: lane.path, env, trim: false });
    if (input.recoverFailureId !== undefined) {
        if (descriptor === undefined) {
            fail('lane has no recorded parent');
        }
        const receipt = recoverNonConflictSyncFailure({
            primaryRoot,
            lanePath: lane.path,
            branch: lane.branch,
            descriptor,
            failureId: input.recoverFailureId,
            git: inspectionPortFor(local, localRaw),
        });
        console.log(
            `recovered ${receipt.quarantinedCount} file(s) from ${receipt.failureId} into ${receipt.quarantineRoot}; childClean=${String(receipt.childCleanAfterRecovery)}`
        );
        return true;
    }
    if (input.admission === undefined) {
        assertNoActiveSyncFailure(primaryRoot, lane.branch, lane.path);
    }
    if (local(['status', '--porcelain=v1', '--untracked-files=all']) !== '') {
        fail('stack child has uncommitted changes');
    }
    return false;
}
