import { createHash, randomUUID } from 'node:crypto';
import {
    closeSync,
    constants,
    existsSync,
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
    assertFailureId,
    assertRecoveryState,
    boundUtf8Bytes,
    buildRecoveryReceipt,
    compareCodeUnits,
    createSyncFailureInspectionPort,
    formatActiveSyncFailureRefusal,
    MAX_SYNC_FAILURE_ERROR_BYTES,
    MAX_SYNC_FAILURE_FILES,
    MAX_SYNC_FAILURE_MANIFEST_BYTES,
    parseAndMatchRecoveryReceipt,
    parsePorcelainStatusZ,
    parseSyncFailureManifest,
    sameFileIdentity,
    syncFailureManifestPath,
    syncFailureQuarantineRoot,
    UNSAFE_SEGMENTS,
    validateRelativeSegments,
    verifyRecoveryManifestIdentity,
    type FileInspectionResult,
    type PathProbeResult,
    type RecordedSyncFailure,
    type SyncFailureFileRecord,
    type SyncFailureInspectionPort,
    type SyncFailureManifest,
    type SyncFailureNonRecoverableEntry,
    type SyncFailurePortHooks,
    type SyncFailureRecoveryReceipt,
} from './syncParentFailureManifest.ts';

import type { LaneStack } from './stackedLanes.ts';

function errnoCode(error: unknown): string | undefined {
    if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
        return error.code;
    }
    return undefined;
}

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
        if (stat.isSymbolicLink()) {
            return { kind: 'non-recoverable', reason: 'symlink-ancestor' };
        }
        if (!stat.isDirectory()) {
            return { kind: 'non-recoverable', reason: 'non-regular-file' };
        }
    }
    const leaf = join(current, segments.at(-1) ?? '');
    const stat = lstatOrAbsent(leaf);
    if (stat === undefined) {
        return { kind: 'absent' };
    }
    if (stat.isSymbolicLink()) {
        return { kind: 'non-recoverable', reason: 'symlink' };
    }
    if (!stat.isFile()) {
        return { kind: 'non-recoverable', reason: 'non-regular-file' };
    }
    const parentReal = realpathSync(dirname(leaf));
    if (parentReal !== rootReal && !parentReal.startsWith(`${rootReal}${sep}`)) {
        return { kind: 'non-recoverable', reason: 'symlink-ancestor' };
    }
    return { kind: 'file', absPath: leaf, stat };
}

function hashOpenedFile(absPath: string, expected: Stats, relPath: string): FileInspectionResult {
    let fd: number;
    try {
        fd = openSync(absPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
        if (errnoCode(error) === 'ELOOP') {
            return { kind: 'non-recoverable', reason: 'symlink' };
        }
        throw error;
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
        const buffer = Buffer.alloc(65_536);
        let total = 0;
        for (
            let count = readSync(fd, buffer, 0, 65_536, null);
            count > 0;
            count = readSync(fd, buffer, 0, 65_536, null)
        ) {
            hash.update(buffer.subarray(0, count));
            total += count;
        }
        if (total !== stat.size) {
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
    if (probe.kind === 'non-recoverable') {
        return probe;
    }
    if (probe.kind === 'absent') {
        return { kind: 'non-recoverable', reason: 'stat-mismatch' };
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
    if (segments.length === 0 || segments.some((segment) => UNSAFE_SEGMENTS.has(segment))) {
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
        const isLast = index === segments.length - 1;
        const invalidDir = !isLast && !stat.isDirectory();
        const invalidLeaf = isLast && (mode === 'absent-or-dir' ? !stat.isDirectory() : !stat.isFile());
        if (invalidDir || invalidLeaf) {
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
        if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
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
        const stat = lstatSync(path);
        if (stat.isSymbolicLink() || !stat.isFile() || readFileSync(path, 'utf8') !== raw) {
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
    let fd: number;
    try {
        fd = openSync(verified, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
        if (errnoCode(error) === 'ELOOP') {
            fail(`sync failure storage path is a symlink: ${verified}`);
        }
        throw error;
    }
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > MAX_SYNC_FAILURE_MANIFEST_BYTES) {
            fail(`sync failure manifest invalid or exceeds ${MAX_SYNC_FAILURE_MANIFEST_BYTES} bytes`);
        }
        const raw = readFileSync(fd, 'utf8');
        if (Buffer.byteLength(raw, 'utf8') > MAX_SYNC_FAILURE_MANIFEST_BYTES) {
            fail(`sync failure manifest exceeds ${MAX_SYNC_FAILURE_MANIFEST_BYTES} bytes`);
        }
        return JSON.parse(raw);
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
    const manifest = parseSyncFailureManifest(readBoundedRegularJson(primaryRoot, manifestPath));
    if (manifest.branch !== branch) {
        fail('sync failure manifest belongs to another branch');
    }
    return { manifestPath, manifest };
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
        if (entry.status !== '??') {
            nonRecoverableEntries.push({
                path: entry.path,
                status: entry.status,
                reason: 'tracked-or-staged-change',
            });
            continue;
        }
        const inspected = inspectChildRegularFile(laneRealPath, entry.path);
        if (inspected.kind === 'file') {
            files.push(inspected.record);
        } else {
            nonRecoverableEntries.push({ path: entry.path, status: entry.status, reason: inspected.reason });
        }
    }
    files.sort((left, right) => compareCodeUnits(left.path, right.path));
    nonRecoverableEntries.sort((left, right) => compareCodeUnits(left.path, right.path));
    return { files, nonRecoverableEntries };
}

export function recordNonConflictSyncFailure(input: {
    primaryRoot: string;
    lanePath: string;
    branch: string;
    descriptor: LaneStack;
    targetCommit: string;
    headBefore: string;
    error: unknown;
    git: SyncFailureInspectionPort;
    now?: () => Date;
    failureId?: string;
}): RecordedSyncFailure | undefined {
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
    const headUnchanged = headAfter === input.headBefore;
    const rawMessage = input.error instanceof Error ? input.error.message : String(input.error);
    const manifest = parseSyncFailureManifest({
        version: 1,
        failureId,
        recordedAt: (input.now ?? (() => new Date()))().toISOString(),
        branch: input.branch,
        laneRealPath,
        descriptor: input.descriptor,
        targetCommit: input.targetCommit,
        headBefore: input.headBefore,
        headAfter,
        headUnchanged,
        mergeHeadPresent,
        unmergedPaths,
        errorMessage: boundUtf8Bytes(rawMessage, MAX_SYNC_FAILURE_ERROR_BYTES),
        quarantineRoot: syncFailureQuarantineRoot(primaryReal, input.branch, failureId),
        recoverable:
            headUnchanged &&
            !mergeHeadPresent &&
            unmergedPaths.length === 0 &&
            nonRecoverableEntries.length === 0 &&
            files.length > 0,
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
        if (source.kind === 'file' && dest.kind === 'file') {
            fail(`refusing recovery for ${entry.path}: both source and quarantine copy exist`);
        }
        if (source.kind === 'absent' && dest.kind === 'absent') {
            fail(`refusing recovery for ${entry.path}: accounted file is missing from child and quarantine`);
        }
        if (source.kind === 'file') {
            const inspected = inspectChildRegularFile(laneReal, entry.path);
            if (inspected.kind !== 'file' || !sameFileIdentity(inspected.record, entry)) {
                fail(`refusing recovery for ${entry.path}: source identity or content changed`);
            }
            if (entry.dev !== quarantineDev) {
                fail(`refusing recovery for ${entry.path}: quarantine volume differs from child volume`);
            }
            pending.push(entry);
            continue;
        }
        const quarantined = inspectChildRegularFile(quarantineFiles, entry.path);
        if (quarantined.kind !== 'file' || !sameFileIdentity(quarantined.record, entry)) {
            fail(`refusing recovery for ${entry.path}: quarantined copy identity or content changed`);
        }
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

export function recoverNonConflictSyncFailure(input: {
    primaryRoot: string;
    lanePath: string;
    branch: string;
    descriptor: LaneStack;
    failureId: string;
    git: SyncFailureInspectionPort;
    renameFile?: (from: string, to: string) => void;
    now?: () => Date;
}): SyncFailureRecoveryReceipt {
    assertFailureId(input.failureId);
    const active = readActiveSyncFailureManifest(input.primaryRoot, input.branch);
    if (active === undefined) {
        fail(`no active sync failure manifest for ${input.branch}`);
    }
    const { manifestPath, manifest } = active;
    const primaryReal = realpathSync(input.primaryRoot);
    const laneReal = realpathSync(input.lanePath);
    verifyRecoveryManifestIdentity({
        manifest,
        failureId: input.failureId,
        branch: input.branch,
        laneReal,
        descriptor: input.descriptor,
        expectedQuarantineRoot: syncFailureQuarantineRoot(primaryReal, input.branch, input.failureId),
    });
    assertRecoveryState(manifest, input.git);
    const quarantineRoot = verifyPrimaryPath(primaryReal, manifest.quarantineRoot, 'absent-or-dir');
    const quarantineFiles = join(quarantineRoot, 'files');
    verifyPrimaryPath(primaryReal, quarantineFiles, 'absent-or-dir');
    ensureDirNoSymlinks(primaryReal, relative(primaryReal, quarantineFiles).split(sep).join('/'));
    const pending = planMoves(manifest, laneReal, quarantineFiles, lstatSync(quarantineFiles).dev);
    executeMoves(pending, laneReal, quarantineFiles, input.renameFile ?? renameSync);
    const headAfter = input.git.head();
    if (headAfter !== manifest.headBefore || input.git.mergeHeadPresent() || input.git.unmergedPaths().length > 0) {
        fail('child git state changed during quarantine recovery');
    }
    const remaining = parsePorcelainStatusZ(input.git.statusZ());
    const accounted = new Set(manifest.files.map((entry) => entry.path));
    const bad = remaining.find((entry) => accounted.has(entry.path) || entry.status !== '??');
    if (bad !== undefined) {
        fail(`unexpected child status after recovery: ${bad.path}`);
    }
    const candidateReceipt = buildRecoveryReceipt(
        manifest,
        laneReal,
        headAfter,
        remaining,
        (input.now ?? (() => new Date()))().toISOString()
    );
    const receiptPath = verifyPrimaryPath(primaryReal, join(quarantineRoot, 'recovery-receipt.json'), 'absent-or-file');
    let receipt = candidateReceipt;
    if (lstatOrAbsent(receiptPath) !== undefined) {
        receipt = parseAndMatchRecoveryReceipt(readBoundedRegularJson(primaryReal, receiptPath), candidateReceipt);
    } else {
        const raw = `${JSON.stringify(candidateReceipt, null, 2)}\n`;
        if (Buffer.byteLength(raw, 'utf8') > MAX_SYNC_FAILURE_MANIFEST_BYTES) {
            fail(`sync failure recovery receipt exceeds ${MAX_SYNC_FAILURE_MANIFEST_BYTES} bytes`);
        }
        writeExclusiveAtomic(receiptPath, raw, false);
    }
    const archive = verifyPrimaryPath(primaryReal, join(quarantineRoot, 'manifest.json'), 'absent-or-file');
    if (lstatOrAbsent(archive) !== undefined) {
        fail(`sync failure archive path already exists: ${archive}`);
    }
    renameSync(verifyPrimaryPath(primaryReal, manifestPath, 'file'), archive);
    return receipt;
}

export function createSyncFailureShellHooks(input: {
    primaryRoot: string;
    lane: string;
    branch: string;
    local: (args: string[]) => string;
    localRaw: (args: string[]) => string;
}): Required<SyncFailurePortHooks> {
    const git = createSyncFailureInspectionPort({ local: input.local, localRaw: input.localRaw, exists: existsSync });
    return {
        activeFailure: () => readActiveSyncFailureManifest(input.primaryRoot, input.branch),
        accountNonConflictFailure: (failure) =>
            recordNonConflictSyncFailure({
                primaryRoot: input.primaryRoot,
                lanePath: input.lane,
                branch: input.branch,
                descriptor: failure.descriptor,
                targetCommit: failure.target,
                headBefore: failure.headBefore,
                error: failure.error,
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
            git: createSyncFailureInspectionPort({ local, localRaw, exists: existsSync }),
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
