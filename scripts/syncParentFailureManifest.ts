import { basename, dirname, isAbsolute, join, sep } from 'node:path';

import { fail, isLaneBranch } from './prContract.ts';
import { laneStackPath, parseLaneStack, type LaneStack } from './stackedLanes.ts';

import type { Stats } from 'node:fs';

export const MAX_SYNC_FAILURE_FILES = 10_000;
export const MAX_SYNC_FAILURE_MANIFEST_BYTES = 4 * 1024 * 1024;
export const MAX_SYNC_FAILURE_ERROR_BYTES = 8_192;

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA40_RE = /^[0-9a-f]{40}$/;
const SHA64_RE = /^[0-9a-f]{64}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
export const UNSAFE_SEGMENTS = new Set(['', '.', '..', '.git']);
const NON_REC_REASONS = new Set([
    'tracked-or-staged-change',
    'symlink',
    'symlink-ancestor',
    'non-regular-file',
    'unsafe-path',
    'stat-mismatch',
]);
const MANIFEST_KEYS =
    'branch,descriptor,errorMessage,failureId,files,headAfter,headBefore,headUnchanged,laneRealPath,mergeHeadPresent,nonRecoverableEntries,quarantineRoot,recordedAt,recoverable,targetCommit,unmergedPaths,version'
        .split(',')
        .sort()
        .join(',');
const FILE_KEYS = 'dev,ino,mode,path,sha256,size';
const NON_REC_KEYS = 'path,reason,status';
const RECEIPT_KEYS =
    'branch,childCleanAfterRecovery,failureId,files,headAfter,headBefore,laneRealPath,quarantineRoot,quarantinedCount,recoveredAt,untouchedForeignPaths,version'
        .split(',')
        .sort()
        .join(',');

export type SyncFailureNonRecoverableReason =
    'tracked-or-staged-change' | 'symlink' | 'symlink-ancestor' | 'non-regular-file' | 'unsafe-path' | 'stat-mismatch';

export type SyncFailureFileRecord = {
    path: string;
    dev: number;
    ino: number;
    mode: number;
    size: number;
    sha256: string;
};

export type SyncFailureNonRecoverableEntry = {
    path: string;
    status: string;
    reason: SyncFailureNonRecoverableReason;
};

export type SyncFailureManifest = {
    version: 1;
    failureId: string;
    recordedAt: string;
    branch: string;
    laneRealPath: string;
    descriptor: LaneStack;
    targetCommit: string;
    headBefore: string;
    headAfter: string;
    headUnchanged: boolean;
    mergeHeadPresent: boolean;
    unmergedPaths: string[];
    errorMessage: string;
    quarantineRoot: string;
    recoverable: boolean;
    files: SyncFailureFileRecord[];
    nonRecoverableEntries: SyncFailureNonRecoverableEntry[];
};

export type SyncFailureRecoveryReceipt = {
    version: 1;
    failureId: string;
    recoveredAt: string;
    branch: string;
    laneRealPath: string;
    headBefore: string;
    headAfter: string;
    quarantineRoot: string;
    quarantinedCount: number;
    untouchedForeignPaths: string[];
    childCleanAfterRecovery: boolean;
    files: SyncFailureFileRecord[];
};

export type RecordedSyncFailure = {
    manifestPath: string;
    manifest: SyncFailureManifest;
};

export type PorcelainStatusEntry = {
    status: string;
    path: string;
};

export type SyncFailureInspectionPort = {
    head: () => string;
    mergeHeadPresent: () => boolean;
    unmergedPaths: () => string[];
    statusZ: () => string;
};

export type SyncFailurePortHooks = {
    activeFailure?: () => RecordedSyncFailure | undefined;
    accountNonConflictFailure?: (input: {
        descriptor: LaneStack;
        target: string;
        headBefore: string;
        error: unknown;
    }) => RecordedSyncFailure | undefined;
};

export type UnsafePathReason = Exclude<SyncFailureNonRecoverableReason, 'tracked-or-staged-change'>;

export type PathProbeResult =
    | { kind: 'absent' }
    | { kind: 'file'; absPath: string; stat: Stats }
    | { kind: 'non-recoverable'; reason: UnsafePathReason };

export type FileInspectionResult =
    { kind: 'file'; record: SyncFailureFileRecord } | { kind: 'non-recoverable'; reason: UnsafePathReason };

export function compareCodeUnits(left: string, right: string): number {
    if (left < right) {
        return -1;
    }
    if (left > right) {
        return 1;
    }
    return 0;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isNonRecReason = (v: unknown): v is SyncFailureNonRecoverableReason =>
    typeof v === 'string' && NON_REC_REASONS.has(v);
const isSortedUnique = (values: readonly string[]): boolean =>
    values.every((value, index) => index === 0 || compareCodeUnits(values[index - 1] ?? '', value) < 0);
const hasExactKeys = (r: Record<string, unknown>, expected: string): boolean =>
    Object.keys(r).sort().join(',') === expected;

export function assertFailureId(failureId: string): void {
    if (!UUID_RE.test(failureId)) {
        fail(`invalid sync failure id: ${failureId}`);
    }
}

export function isUnsafeSegment(segment: string): boolean {
    return UNSAFE_SEGMENTS.has(segment.toLowerCase());
}

export function validateRelativeSegments(relPath: string): string[] | undefined {
    if (
        relPath === '' ||
        relPath.startsWith('/') ||
        relPath.endsWith('/') ||
        relPath.includes('\0') ||
        relPath.includes('\\') ||
        (sep !== '/' && relPath.includes(sep))
    ) {
        return undefined;
    }
    const segments = relPath.split('/');
    return segments.some((segment) => isUnsafeSegment(segment)) ? undefined : segments;
}

export function sameFileIdentity(left: SyncFailureFileRecord, right: SyncFailureFileRecord): boolean {
    return (
        left.path === right.path &&
        left.dev === right.dev &&
        left.ino === right.ino &&
        left.mode === right.mode &&
        left.size === right.size &&
        left.sha256 === right.sha256
    );
}

export function sameDescriptor(left: LaneStack, right: LaneStack): boolean {
    return (
        left.childBranch === right.childBranch &&
        left.parentBranch === right.parentBranch &&
        left.forkHead === right.forkHead &&
        left.parentHead === right.parentHead &&
        left.parentPullRequest === right.parentPullRequest
    );
}

export function parseRecoverFailureArg(args: string[], usage: string): { lane: string; recoverFailureId: string } {
    const [flag, lane, mode, failureId] = args;
    if (
        args.length !== 4 ||
        flag !== '--lane' ||
        lane === undefined ||
        !isAbsolute(lane) ||
        mode !== '--recover-failure' ||
        failureId === undefined ||
        !UUID_RE.test(failureId)
    ) {
        fail(usage);
    }
    return { lane, recoverFailureId: failureId };
}

export function syncFailureManifestPath(primaryRoot: string, branch: string): string {
    return `${laneStackPath(primaryRoot, branch)}.sync-failure.json`;
}

export function syncFailureQuarantineRoot(primaryRoot: string, branch: string, failureId: string): string {
    assertFailureId(failureId);
    const stackPath = laneStackPath(primaryRoot, branch);
    return join(dirname(stackPath), `${basename(stackPath, '.json')}.sync-failures`, failureId);
}

export function boundUtf8Bytes(input: string, maxBytes: number): string {
    if (Buffer.byteLength(input, 'utf8') <= maxBytes) {
        return input;
    }
    const suffix = '...[truncated]';
    const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
    let output = '';
    let used = 0;
    for (const char of input) {
        const bytes = Buffer.byteLength(char, 'utf8');
        if (used + bytes > budget) {
            break;
        }
        output += char;
        used += bytes;
    }
    return `${output}${suffix}`;
}

export function parsePorcelainStatusZ(raw: string): PorcelainStatusEntry[] {
    if (raw === '') {
        return [];
    }
    if (!raw.endsWith('\0')) {
        fail('git status porcelain output is truncated');
    }
    const tokens = raw.split('\0').slice(0, -1);
    const entries: PorcelainStatusEntry[] = [];
    for (let index = 0; index < tokens.length; index += 1) {
        const entry = tokens[index];
        if (entry === undefined || entry.length < 4 || entry[2] !== ' ') {
            fail('invalid git status porcelain entry');
        }
        const status = entry.slice(0, 2);
        const path = entry.slice(3);
        if (status.includes('R') || status.includes('C')) {
            index += 1;
            const origPath = tokens[index];
            if (origPath === undefined || origPath === '') {
                fail('git status rename/copy entry is missing original path');
            }
        }
        entries.push({ status, path });
    }
    return entries.sort((left, right) => compareCodeUnits(left.path, right.path));
}

function parseFileRecords(value: unknown): SyncFailureFileRecord[] {
    if (!Array.isArray(value) || value.length > MAX_SYNC_FAILURE_FILES) {
        fail('invalid sync failure manifest files');
    }
    const records: SyncFailureFileRecord[] = [];
    for (const e of value) {
        if (
            !isRecord(e) ||
            !hasExactKeys(e, FILE_KEYS) ||
            typeof e.path !== 'string' ||
            validateRelativeSegments(e.path) === undefined ||
            !isNonNegInt(e.dev) ||
            !isNonNegInt(e.ino) ||
            !isNonNegInt(e.mode) ||
            !isNonNegInt(e.size) ||
            typeof e.sha256 !== 'string' ||
            !SHA64_RE.test(e.sha256)
        ) {
            fail('invalid sync failure manifest file record');
        }
        records.push({ path: e.path, dev: e.dev, ino: e.ino, mode: e.mode, size: e.size, sha256: e.sha256 });
    }
    if (!isSortedUnique(records.map((r) => r.path))) {
        fail('invalid sync failure manifest file ordering');
    }
    return records;
}

function parseNonRecoverable(value: unknown): SyncFailureNonRecoverableEntry[] {
    if (!Array.isArray(value) || value.length > MAX_SYNC_FAILURE_FILES) {
        fail('invalid sync failure manifest nonRecoverableEntries');
    }
    const entries: SyncFailureNonRecoverableEntry[] = [];
    for (const entry of value) {
        if (
            !isRecord(entry) ||
            !hasExactKeys(entry, NON_REC_KEYS) ||
            typeof entry.path !== 'string' ||
            entry.path === '' ||
            typeof entry.status !== 'string' ||
            entry.status.length !== 2 ||
            !isNonRecReason(entry.reason)
        ) {
            fail('invalid sync failure manifest non-recoverable entry');
        }
        entries.push({ path: entry.path, status: entry.status, reason: entry.reason });
    }
    if (!isSortedUnique(entries.map((entry) => entry.path))) {
        fail('invalid sync failure manifest non-recoverable ordering');
    }
    return entries;
}

function readStringIf(row: Record<string, unknown>, key: string, check: (value: string) => boolean): string {
    const value = row[key];
    if (typeof value !== 'string' || !check(value)) {
        fail(`invalid sync failure manifest ${key}`);
    }
    return value;
}

function readBoolean(row: Record<string, unknown>, key: string): boolean {
    const value = row[key];
    if (typeof value !== 'boolean') {
        fail(`invalid sync failure manifest ${key}`);
    }
    return value;
}

function parseManifestHeader(row: Record<string, unknown>) {
    if (row.version !== 1) {
        fail('invalid sync failure manifest version');
    }
    const header = {
        failureId: readStringIf(row, 'failureId', (v) => UUID_RE.test(v)),
        recordedAt: readStringIf(row, 'recordedAt', (v) => ISO_RE.test(v) && !Number.isNaN(Date.parse(v))),
        branch: readStringIf(row, 'branch', (v) => isLaneBranch(v)),
        laneRealPath: readStringIf(row, 'laneRealPath', (v) => isAbsolute(v)),
        targetCommit: readStringIf(row, 'targetCommit', (v) => SHA40_RE.test(v)),
        headBefore: readStringIf(row, 'headBefore', (v) => SHA40_RE.test(v)),
        headAfter: readStringIf(row, 'headAfter', (v) => SHA40_RE.test(v)),
        headUnchanged: readBoolean(row, 'headUnchanged'),
        mergeHeadPresent: readBoolean(row, 'mergeHeadPresent'),
        errorMessage: readStringIf(
            row,
            'errorMessage',
            (v) => Buffer.byteLength(v, 'utf8') <= MAX_SYNC_FAILURE_ERROR_BYTES
        ),
        quarantineRoot: readStringIf(row, 'quarantineRoot', (v) => isAbsolute(v)),
        recoverable: readBoolean(row, 'recoverable'),
    };
    return header;
}

export function parseSyncFailureManifest(value: unknown): SyncFailureManifest {
    if (!isRecord(value) || !hasExactKeys(value, MANIFEST_KEYS)) {
        fail('invalid sync failure manifest');
    }
    const header = parseManifestHeader(value);
    const unmergedPaths = value.unmergedPaths;
    if (
        !Array.isArray(unmergedPaths) ||
        !unmergedPaths.every((e): e is string => typeof e === 'string' && e !== '') ||
        !isSortedUnique(unmergedPaths)
    ) {
        fail('invalid sync failure manifest unmergedPaths');
    }
    const descriptor = parseLaneStack(value.descriptor);
    const files = parseFileRecords(value.files);
    const nonRecoverableEntries = parseNonRecoverable(value.nonRecoverableEntries);
    const filePaths = new Set(files.map((entry) => entry.path));
    const expectedRecoverable =
        header.headUnchanged &&
        !header.mergeHeadPresent &&
        unmergedPaths.length === 0 &&
        nonRecoverableEntries.length === 0 &&
        files.length > 0;
    if (
        descriptor.childBranch !== header.branch ||
        header.headUnchanged !== (header.headBefore === header.headAfter) ||
        files.length + nonRecoverableEntries.length > MAX_SYNC_FAILURE_FILES ||
        nonRecoverableEntries.some((entry) => filePaths.has(entry.path)) ||
        header.recoverable !== expectedRecoverable
    ) {
        fail('sync failure manifest recoverable invariant mismatch');
    }
    return { version: 1, ...header, descriptor, unmergedPaths, files, nonRecoverableEntries };
}

export function formatNonConflictSyncFailureMessage(report: RecordedSyncFailure, lanePath: string): string {
    const { manifest, manifestPath } = report;
    const lines = [
        `non-conflict stack synchronization failure (id=${manifest.failureId}): ${manifest.errorMessage}`,
        `manifest: ${manifestPath}`,
        `headUnchanged=${String(manifest.headUnchanged)} mergeHeadPresent=${String(manifest.mergeHeadPresent)} unmerged=${manifest.unmergedPaths.length} accountedFiles=${manifest.files.length} nonRecoverable=${manifest.nonRecoverableEntries.length}`,
    ];
    if (manifest.recoverable) {
        lines.push(
            `quarantine recovery: pnpm lane:sync-parent --lane ${lanePath} --recover-failure ${manifest.failureId}`,
            'do not run git clean, git reset, or retry synchronization before resolving the underlying fault.'
        );
    } else {
        const reasons = [...new Set(manifest.nonRecoverableEntries.map((entry) => entry.reason))].join(', ');
        lines.push(
            `recovery refused automatically (non-recoverable state${reasons === '' ? '' : `: ${reasons}`}); inspect the manifest and child worktree manually before touching any files.`
        );
    }
    return lines.join('\n');
}

export function formatActiveSyncFailureRefusal(
    manifestPath: string,
    manifest: SyncFailureManifest,
    lanePath: string
): string {
    const guidance = manifest.recoverable
        ? `resolve the underlying fault, then run: pnpm lane:sync-parent --lane ${lanePath} --recover-failure ${manifest.failureId}`
        : 'manifest is marked non-recoverable; inspect the manifest and child worktree manually.';
    return `active non-conflict stack synchronization failure blocks synchronization (id=${manifest.failureId})\nmanifest: ${manifestPath}\n${guidance}`;
}

export function assertPortNoActiveSyncFailure(port: SyncFailurePortHooks, lanePath?: string): void {
    const active = port.activeFailure?.();
    if (active !== undefined) {
        fail(
            formatActiveSyncFailureRefusal(
                active.manifestPath,
                active.manifest,
                lanePath ?? active.manifest.laneRealPath
            )
        );
    }
}

export function handleNonConflictMergeFailure(
    port: SyncFailurePortHooks,
    input: { descriptor: LaneStack; target: string; headBefore: string; error: unknown; lanePath?: string }
): void {
    const report = port.accountNonConflictFailure?.({
        descriptor: input.descriptor,
        target: input.target,
        headBefore: input.headBefore,
        error: input.error,
    });
    if (report !== undefined) {
        throw new Error(formatNonConflictSyncFailureMessage(report, input.lanePath ?? report.manifest.laneRealPath), {
            cause: input.error,
        });
    }
}

export function assertRecoveryState(
    manifest: SyncFailureManifest,
    git: SyncFailureInspectionPort
): { head: string; status: PorcelainStatusEntry[] } {
    const head = git.head();
    if (head !== manifest.headBefore) {
        fail('child HEAD changed since sync failure was recorded');
    }
    if (git.mergeHeadPresent()) {
        fail('child has MERGE_HEAD present; refusing automatic quarantine recovery');
    }
    if (git.unmergedPaths().length > 0) {
        fail('child has unmerged paths; refusing automatic quarantine recovery');
    }
    const status = parsePorcelainStatusZ(git.statusZ());
    const tracked = status.find((entry) => entry.status !== '??');
    if (tracked !== undefined) {
        fail(`child has tracked or staged changes; refusing automatic quarantine recovery: ${tracked.path}`);
    }
    return { head, status };
}

export function createSyncFailureInspectionPort(input: {
    local: (args: string[]) => string;
    localRaw: (args: string[]) => string;
    exists: (path: string) => boolean;
}): SyncFailureInspectionPort {
    return {
        head: () => input.local(['rev-parse', '--verify', 'HEAD^{commit}']),
        mergeHeadPresent: () => input.exists(join(input.local(['rev-parse', '--absolute-git-dir']), 'MERGE_HEAD')),
        unmergedPaths: () =>
            input.localRaw(['diff', '--name-only', '--diff-filter=U', '-z']).split('\0').filter(Boolean),
        statusZ: () => input.localRaw(['status', '--porcelain=v1', '-z', '--untracked-files=all']),
    };
}

type SyncFailureLaneInput = {
    primaryRoot: string;
    lanePath: string;
    branch: string;
    descriptor: LaneStack;
    git: SyncFailureInspectionPort;
    now?: () => Date;
};
export type SyncFailureRecordInput = SyncFailureLaneInput & {
    targetCommit: string;
    headBefore: string;
    error: unknown;
    failureId?: string;
};
export type SyncFailureRecoverInput = SyncFailureLaneInput & {
    failureId: string;
    renameFile?: (from: string, to: string) => void;
    quarantineDev?: number;
};

export function buildSyncFailureManifest(
    input: Omit<SyncFailureManifest, 'version' | 'headUnchanged' | 'errorMessage' | 'recoverable'> & { error: unknown }
): SyncFailureManifest {
    const { error, ...rest } = input;
    const headUnchanged = rest.headAfter === rest.headBefore;
    const rawMessage = error instanceof Error ? error.message : String(error);
    return parseSyncFailureManifest({
        ...rest,
        version: 1,
        headUnchanged,
        errorMessage: boundUtf8Bytes(rawMessage, MAX_SYNC_FAILURE_ERROR_BYTES),
        recoverable:
            headUnchanged &&
            !rest.mergeHeadPresent &&
            rest.unmergedPaths.length === 0 &&
            rest.nonRecoverableEntries.length === 0 &&
            rest.files.length > 0,
    });
}

export function buildRecoveryReceipt(
    manifest: SyncFailureManifest,
    laneReal: string,
    headAfter: string,
    remaining: readonly PorcelainStatusEntry[],
    recoveredAt: string
): SyncFailureRecoveryReceipt {
    return {
        version: 1,
        failureId: manifest.failureId,
        recoveredAt,
        branch: manifest.branch,
        laneRealPath: laneReal,
        headBefore: manifest.headBefore,
        headAfter,
        quarantineRoot: manifest.quarantineRoot,
        quarantinedCount: manifest.files.length,
        untouchedForeignPaths: remaining.map((entry) => entry.path),
        childCleanAfterRecovery: remaining.length === 0,
        files: manifest.files,
    };
}

export function verifyRecoveryManifestIdentity(
    manifest: SyncFailureManifest,
    failureId: string,
    branch: string,
    laneReal: string,
    descriptor: LaneStack,
    expectedQuarantineRoot: string
): void {
    if (
        manifest.failureId !== failureId ||
        manifest.branch !== branch ||
        manifest.laneRealPath !== laneReal ||
        !sameDescriptor(manifest.descriptor, descriptor) ||
        manifest.quarantineRoot !== expectedQuarantineRoot ||
        !manifest.recoverable
    ) {
        fail('active sync failure manifest is not recoverable for this child lane and descriptor');
    }
}

export function assertExistingReceiptMatchesManifest(
    value: unknown,
    manifest: SyncFailureManifest,
    laneReal: string
): SyncFailureRecoveryReceipt {
    if (!isRecord(value) || !hasExactKeys(value, RECEIPT_KEYS) || value.version !== 1) {
        fail('invalid existing sync failure recovery receipt');
    }
    const recoveredAt = readStringIf(value, 'recoveredAt', (v) => ISO_RE.test(v) && !Number.isNaN(Date.parse(v)));
    const foreign = value.untouchedForeignPaths;
    if (
        !Array.isArray(foreign) ||
        !foreign.every((entry): entry is string => typeof entry === 'string' && entry !== '') ||
        !isSortedUnique(foreign) ||
        typeof value.childCleanAfterRecovery !== 'boolean' ||
        value.childCleanAfterRecovery !== (foreign.length === 0)
    ) {
        fail('invalid existing sync failure recovery receipt fields');
    }
    const files = parseFileRecords(value.files);
    const sameFiles =
        files.length === manifest.files.length &&
        files.every((record, index) => {
            const target = manifest.files[index];
            return target !== undefined && sameFileIdentity(record, target);
        });
    if (
        value.failureId !== manifest.failureId ||
        value.branch !== manifest.branch ||
        value.laneRealPath !== laneReal ||
        value.headBefore !== manifest.headBefore ||
        value.headAfter !== manifest.headBefore ||
        value.quarantineRoot !== manifest.quarantineRoot ||
        value.quarantinedCount !== manifest.files.length ||
        !sameFiles
    ) {
        fail('existing sync failure recovery receipt does not match current recovery state');
    }
    return {
        ...buildRecoveryReceipt(
            manifest,
            laneReal,
            manifest.headBefore,
            foreign.map((path) => ({ status: '??', path })),
            recoveredAt
        ),
        childCleanAfterRecovery: value.childCleanAfterRecovery,
    };
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
    return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function parseAndMatchRecoveryReceipt(
    value: unknown,
    manifest: SyncFailureManifest,
    expected: SyncFailureRecoveryReceipt
): SyncFailureRecoveryReceipt {
    const parsed = assertExistingReceiptMatchesManifest(value, manifest, expected.laneRealPath);
    if (
        !sameStringList(parsed.untouchedForeignPaths, expected.untouchedForeignPaths) ||
        parsed.childCleanAfterRecovery !== expected.childCleanAfterRecovery
    ) {
        fail('existing sync failure recovery receipt does not match current recovery state');
    }
    return parsed;
}
