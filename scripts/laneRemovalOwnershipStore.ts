import { createHash, randomUUID } from 'node:crypto';
import {
    closeSync,
    constants,
    fstatSync,
    fsyncSync,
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
import { basename, isAbsolute, join, resolve } from 'node:path';

import { isCustomLaneId } from './customLanePath.ts';
import { unsafeCredentialReason } from './evidenceSafety.ts';
import { AUTHOR_LOCK_REASON } from './githubAppIdentity.ts';
import {
    folderIsAbsent,
    isCanonicalDirectory,
    isValidDirectoryStat,
    LaneSafetyRefusal,
    sameDirectoryStat,
    type DirectoryStat,
} from './laneOperationProbe.ts';
import { parseJsonWithoutDuplicateMembers } from './uniqueKeyJson.ts';

export const MAX_GITFILE_BYTES = 16_384;

const STORAGE_DIR_NAME = 'sourdaw-failed-removal-ownership';
const MAX_RECORD_BYTES = 65_536;
const MAX_REASON_LENGTH = 512;
const HASH_CHUNK_BYTES = 64 * 1024;
const RECORD_KEYS = [
    'version',
    'repository',
    'primaryRoot',
    'path',
    'head',
    'branch',
    'detached',
    'lockReason',
    'customLaneId',
    'directory',
    'administrationPath',
    'gitfileContent',
    'gitfilePresent',
    'remainderDigest',
    'recordedAt',
    'failureReason',
] as const;
const ALLOWED_RECORD_KEYS = new Set<string>(RECORD_KEYS);

export type PreRemovalOwnership =
    | {
          repository: string;
          primaryRoot: string;
          path: string;
          head: string;
          branch: string;
          detached: false;
          lockReason: typeof AUTHOR_LOCK_REASON;
          customLaneId?: string;
          directory: DirectoryStat;
          administrationPath: string;
          gitfileContent: string;
      }
    | {
          repository: string;
          primaryRoot: string;
          path: string;
          head: string;
          branch?: undefined;
          detached: true;
          lockReason?: typeof AUTHOR_LOCK_REASON;
          customLaneId?: undefined;
          directory: DirectoryStat;
          administrationPath: string;
          gitfileContent: string;
      };

export type FailedRemovalOwnershipRecord = PreRemovalOwnership & {
    version: 1;
    gitfilePresent: boolean;
    remainderDigest: string;
    recordedAt: string;
    failureReason: string;
};

export type OwnershipShell = { capture: (command: string, args: string[]) => string };

export const sha256 = (input: string): string => createHash('sha256').update(input).digest('hex');

const recordKey = (target: string): string => sha256(resolve(target));

export function refuseOwnership(message: string): never {
    throw new LaneSafetyRefusal(message);
}

function isValidIsoTimestamp(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
        Number.isFinite(Date.parse(value)) &&
        new Date(Date.parse(value)).toISOString() === value
    );
}

export function sanitizeFailureReason(error: unknown): string {
    const raw = (error instanceof Error ? error.message : String(error)).replaceAll(/[\r\n\u2028\u2029]/g, ' ').trim();
    if (unsafeCredentialReason(raw) !== undefined) {
        return 'native removal failed (private details withheld)';
    }
    return (raw === '' ? 'native removal failed' : raw).slice(0, MAX_REASON_LENGTH);
}

function assertNoFollowAvailable(): void {
    if (!(constants.O_NOFOLLOW > 0) || !(constants.O_NONBLOCK > 0)) {
        throw new Error('no-follow nonblocking file inspection is unavailable');
    }
}

function openNoFollow(path: string): number | undefined {
    try {
        return openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
        const code = error instanceof Error && 'code' in error ? error.code : undefined;
        if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP' || code === 'EISDIR') {
            return undefined;
        }
        throw error;
    }
}

export function readRegularFileBytes(path: string, maxBytes: number): Buffer | undefined {
    assertNoFollowAvailable();
    const before = path.includes('\0') ? undefined : lstatSync(path, { throwIfNoEntry: false });
    if (before === undefined || !before.isFile() || before.isSymbolicLink() || before.size > maxBytes) {
        return undefined;
    }
    const fd = openNoFollow(path);
    if (fd === undefined) {
        return undefined;
    }
    try {
        const opened = fstatSync(fd);
        const ok = opened.isFile() && sameDirectoryStat(opened, before) && opened.size <= maxBytes;
        const bytes = ok ? readFileSync(fd) : undefined;
        const after = fstatSync(fd);
        const stable =
            after.size === opened.size && after.mtimeMs === opened.mtimeMs && after.ctimeMs === opened.ctimeMs;
        return ok && stable ? bytes : undefined;
    } finally {
        closeSync(fd);
    }
}

export function readRegularTextFile(path: string): string | undefined {
    const bytes = readRegularFileBytes(path, MAX_GITFILE_BYTES);
    return bytes === undefined ? undefined : bytes.toString('utf8').replace(/\r?\n$/, '');
}

export function hashRegularFile(path: string, expected: Stats): string {
    assertNoFollowAvailable();
    const same = (stat: Stats) =>
        stat.isFile() &&
        stat.dev === expected.dev &&
        stat.ino === expected.ino &&
        stat.size === expected.size &&
        stat.mtimeMs === expected.mtimeMs;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        if (!same(fstatSync(fd))) {
            refuseOwnership(`remainder file changed during inspection: ${path}`);
        }
        const hash = createHash('sha256');
        const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
        for (
            let read = readSync(fd, buffer, 0, buffer.length, null);
            read > 0;
            read = readSync(fd, buffer, 0, buffer.length, null)
        ) {
            hash.update(buffer.subarray(0, read));
        }
        if (!same(fstatSync(fd))) {
            refuseOwnership(`remainder file changed during hashing: ${path}`);
        }
        return hash.digest('hex');
    } finally {
        closeSync(fd);
    }
}

export function resolveCommonGitDir(shell: OwnershipShell, primaryRoot: string): string {
    const common = realpathSync(
        shell.capture('git', ['-C', primaryRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir'])
    );
    if (!isCanonicalDirectory(common)) {
        refuseOwnership('repository common git directory is not canonical');
    }
    return common;
}

function storageDirFor(commonGitDir: string, create: boolean): string | undefined {
    const storageDir = join(commonGitDir, STORAGE_DIR_NAME);
    if (create) {
        mkdirSync(storageDir, { recursive: true, mode: 0o700 });
    } else if (folderIsAbsent(storageDir)) {
        return undefined;
    }
    if (!isCanonicalDirectory(storageDir)) {
        refuseOwnership('failed-removal ownership storage directory is not canonical');
    }
    return storageDir;
}

function fsyncDirectory(directory: string): void {
    const fd = openSync(directory, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }
}

function hasControlCharacters(value: string): boolean {
    for (const character of value) {
        const code = character.charCodeAt(0);
        if (code <= 0x1f || code === 0x7f) {
            return true;
        }
    }
    return false;
}

function hasValidRecordStrings(record: Record<string, unknown>, detached: boolean): boolean {
    const nonEmptyKeys = detached ? (['repository', 'head'] as const) : (['repository', 'head', 'branch'] as const);
    const absKeys = ['primaryRoot', 'path', 'administrationPath'] as const;
    const checkedKeys = [...nonEmptyKeys, ...absKeys, 'gitfileContent'] as const;
    const noControls = checkedKeys.every(
        (key) => typeof record[key] === 'string' && !hasControlCharacters(record[key])
    );
    const validAbs = absKeys.every(
        (key) => typeof record[key] === 'string' && isAbsolute(record[key]) && record[key] === resolve(record[key])
    );
    const adminName = typeof record.administrationPath === 'string' ? basename(record.administrationPath) : '';
    return (
        noControls &&
        validAbs &&
        nonEmptyKeys.every((key) => typeof record[key] === 'string' && record[key] !== '') &&
        typeof record.head === 'string' &&
        /^[0-9a-f]{40,64}$/.test(record.head) &&
        adminName !== '' &&
        adminName !== '.' &&
        adminName !== '..' &&
        typeof record.gitfileContent === 'string' &&
        record.gitfileContent.length <= MAX_GITFILE_BYTES &&
        record.gitfileContent.startsWith('gitdir: ') &&
        typeof record.remainderDigest === 'string' &&
        /^[a-f0-9]{64}$/.test(record.remainderDigest) &&
        typeof record.failureReason === 'string' &&
        record.failureReason.length <= MAX_REASON_LENGTH
    );
}

function isValidOwnershipRecord(value: unknown): value is FailedRemovalOwnershipRecord {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const record = value as Record<string, unknown>;
    if (
        !Object.keys(record).every((key) => ALLOWED_RECORD_KEYS.has(key)) ||
        record.version !== 1 ||
        typeof record.detached !== 'boolean' ||
        !isValidDirectoryStat(record.directory) ||
        typeof record.gitfilePresent !== 'boolean' ||
        !isValidIsoTimestamp(record.recordedAt)
    ) {
        return false;
    }
    if (record.detached) {
        return (
            record.branch === undefined &&
            record.customLaneId === undefined &&
            (record.lockReason === undefined || record.lockReason === AUTHOR_LOCK_REASON) &&
            hasValidRecordStrings(record, true)
        );
    }
    return (
        record.lockReason === AUTHOR_LOCK_REASON &&
        (record.customLaneId === undefined || isCustomLaneId(record.customLaneId)) &&
        hasValidRecordStrings(record, false)
    );
}

export function writeOwnershipRecord(commonGitDir: string, target: string, record: FailedRemovalOwnershipRecord): void {
    assertNoFollowAvailable();
    const storageDir = storageDirFor(commonGitDir, true)!;
    const key = recordKey(target);
    const dest = join(storageDir, `${key}.json`);
    const temp = join(storageDir, `.${key}.${randomUUID()}.tmp`);
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let closed = false;
    try {
        writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`);
        fsyncSync(fd);
        closeSync(fd);
        closed = true;
        const existing = lstatSync(dest, { throwIfNoEntry: false });
        if (existing !== undefined && (!existing.isFile() || existing.isSymbolicLink())) {
            refuseOwnership('failed-removal ownership record target is not a regular file');
        }
        renameSync(temp, dest);
        fsyncDirectory(storageDir);
    } catch (error) {
        if (!closed) {
            closeSync(fd);
        }
        try {
            unlinkSync(temp);
        } catch (cleanupError) {
            process.stderr.write(`failed to remove temp ownership record: ${sanitizeFailureReason(cleanupError)}\n`);
        }
        throw error;
    }
}

export function hasOwnershipRecord(commonGitDir: string, target: string): boolean {
    const storageDir = storageDirFor(commonGitDir, false);
    if (storageDir === undefined) {
        return false;
    }
    return lstatSync(join(storageDir, `${recordKey(target)}.json`), { throwIfNoEntry: false }) !== undefined;
}

export function readOwnershipRecord(commonGitDir: string, target: string): FailedRemovalOwnershipRecord | undefined {
    const storageDir = storageDirFor(commonGitDir, false);
    if (storageDir === undefined) {
        return undefined;
    }
    const recordPath = join(storageDir, `${recordKey(target)}.json`);
    if (folderIsAbsent(recordPath)) {
        return undefined;
    }
    const bytes = readRegularFileBytes(recordPath, MAX_RECORD_BYTES);
    if (bytes === undefined) {
        refuseOwnership('failed-removal ownership record is not a regular file');
    }
    let parsed: unknown;
    try {
        parsed = parseJsonWithoutDuplicateMembers(bytes.toString('utf8'));
    } catch {
        refuseOwnership('failed-removal ownership record is corrupted');
    }
    if (!isValidOwnershipRecord(parsed)) {
        refuseOwnership('failed-removal ownership record is invalid');
    }
    return parsed;
}

export function clearOwnershipRecord(commonGitDir: string, target: string): void {
    const storageDir = storageDirFor(commonGitDir, false);
    if (storageDir === undefined) {
        return;
    }
    const recordPath = join(storageDir, `${recordKey(target)}.json`);
    const existing = lstatSync(recordPath, { throwIfNoEntry: false });
    if (existing === undefined) {
        return;
    }
    if (!existing.isFile() || existing.isSymbolicLink()) {
        refuseOwnership('failed-removal ownership record is not a regular file');
    }
    unlinkSync(recordPath);
    fsyncDirectory(storageDir);
}
