import { spawnSync } from 'node:child_process';
import {
    existsSync,
    lstatSync,
    mkdtempSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmdirSync,
} from 'node:fs';
import {
    basename,
    dirname,
    isAbsolute,
    join,
    posix,
} from 'node:path';

import {
    RELEASE_PROOF_ARCHIVE_LIMITS,
    type DirectoryIdentity,
    type ReleaseProofOwnedEntry,
    type ReleaseProofPublicationIdentity,
    type ReleaseProofPublicationReceipt,
} from './contracts.ts';
import { directoryIdentity, sameDirectoryIdentity } from './directory-identity.ts';
import { isRecord } from './primitives.ts';
import { OWNED_PATH_REMOVER } from './publication-scripts.ts';

const ATOMIC_RENAME_INTERPRETER = '/usr/bin/python3';

type TrustedSystemInterpreterStats = {
    isDirectory: () => boolean;
    isFile: () => boolean;
    isSymbolicLink: () => boolean;
    mode: number;
    uid: number;
};

type TrustedSystemInterpreterReader = {
    lstat: (path: string) => TrustedSystemInterpreterStats;
    realpath: (path: string) => string;
};

function isTrustedRootOwnedExecutable(stats: TrustedSystemInterpreterStats): boolean {
    return stats.isFile() && stats.uid === 0 && (stats.mode & 0o022) === 0;
}

function isTrustedRootOwnedDirectory(stats: TrustedSystemInterpreterStats): boolean {
    return stats.isDirectory() && !stats.isSymbolicLink() && stats.uid === 0 && (stats.mode & 0o022) === 0;
}

export function validateTrustedSystemInterpreter(
    interpreterPath = ATOMIC_RENAME_INTERPRETER,
    reader: TrustedSystemInterpreterReader = {
        lstat: (path) => lstatSync(path),
        realpath: (path) => realpathSync(path),
    }
): string {
    const realPath = reader.realpath(interpreterPath);
    if (!isAbsolute(realPath) || !isTrustedRootOwnedExecutable(reader.lstat(realPath))) {
        throw new Error('trusted interpreter real path is not a root-owned non-writable file');
    }
    let ancestor = dirname(realPath);
    while (true) {
        if (!isTrustedRootOwnedDirectory(reader.lstat(ancestor))) {
            throw new Error(`trusted interpreter ancestor is not a root-owned non-writable directory: ${ancestor}`);
        }
        const parent = dirname(ancestor);
        if (parent === ancestor) {
            break;
        }
        ancestor = parent;
    }
    return realPath;
}

export function trustedAtomicRenameInterpreter(): string {
    try {
        return validateTrustedSystemInterpreter();
    } catch {
        throw new Error('atomic release proof publication has no trusted system helper');
    }
}

function publicationIdentity(value: unknown): value is ReleaseProofPublicationIdentity {
    return (
        isRecord(value) &&
        typeof value.dev === 'string' &&
        /^[0-9]+$/u.test(value.dev) &&
        typeof value.ino === 'string' &&
        /^[0-9]+$/u.test(value.ino)
    );
}

function ownedEntry(value: unknown): value is ReleaseProofOwnedEntry {
    return (
        isRecord(value) &&
        typeof value.dev === 'string' &&
        /^[0-9]+$/u.test(value.dev) &&
        typeof value.ino === 'string' &&
        /^[0-9]+$/u.test(value.ino) &&
        (value.kind === 'directory' || value.kind === 'entry') &&
        typeof value.path === 'string' &&
        value.path.length > 0 &&
        !value.path.includes('\\') &&
        !posix.isAbsolute(value.path) &&
        posix.normalize(value.path) === value.path &&
        !value.path.split('/').includes('..')
    );
}

export type PublicationReceiptRead =
    | { status: 'parsed'; receipt: ReleaseProofPublicationReceipt }
    | { status: 'unparsed' };

export function parsePublicationReceipt(value: string | undefined): PublicationReceiptRead {
    if (value === undefined || value.length === 0) {
        return { status: 'unparsed' };
    }
    try {
        const parsed: unknown = JSON.parse(value);
        if (
            !isRecord(parsed) ||
            typeof parsed.path !== 'string' ||
            !isAbsolute(parsed.path) ||
            !publicationIdentity(parsed.identity) ||
            !Array.isArray(parsed.entries) ||
            !parsed.entries.every(ownedEntry)
        ) {
            return { status: 'unparsed' };
        }
        const entries = parsed.entries;
        if (new Set(entries.map((entry) => entry.path)).size !== entries.length) {
            return { status: 'unparsed' };
        }
        return { receipt: { entries, identity: parsed.identity, path: parsed.path }, status: 'parsed' };
    } catch {
        return { status: 'unparsed' };
    }
}

export function ownedPathEntries(root: string): ReleaseProofOwnedEntry[] {
    const rootMetadata = lstatSync(root, { bigint: true });
    if (!rootMetadata.isDirectory()) {
        return [];
    }
    const entries: ReleaseProofOwnedEntry[] = [];
    const directories = [{ absolute: root, relative: '' }];
    while (directories.length > 0) {
        const directory = directories.pop();
        if (directory === undefined) {
            break;
        }
        for (const child of readdirSync(directory.absolute, { withFileTypes: true })) {
            const absolute = join(directory.absolute, child.name);
            const path = directory.relative === '' ? child.name : `${directory.relative}/${child.name}`;
            const metadata = lstatSync(absolute, { bigint: true });
            const kind = metadata.isDirectory() ? 'directory' : 'entry';
            entries.push({ dev: String(metadata.dev), ino: String(metadata.ino), kind, path });
            if (entries.length > RELEASE_PROOF_ARCHIVE_LIMITS.entries) {
                throw new Error('owned cleanup manifest exceeds the entry count limit');
            }
            if (path.split('/').length > RELEASE_PROOF_ARCHIVE_LIMITS.pathDepth) {
                throw new Error('owned cleanup manifest exceeds the path depth limit');
            }
            if (kind === 'directory') {
                directories.push({ absolute, relative: path });
            }
        }
    }
    return entries.sort((left, right) => {
        if (left.path === right.path) {
            return 0;
        }
        return left.path < right.path ? -1 : 1;
    });
}

type OwnedPathCleanupResult = { state: 'absent' | 'removed' } | { state: 'preserved'; path: string };

export function removeOwnedPath(
    path: string,
    expectedIdentity?: DirectoryIdentity,
    quarantineParent = dirname(path),
    expectedEntries?: readonly ReleaseProofOwnedEntry[]
): OwnedPathCleanupResult {
    let identity = expectedIdentity;
    let currentIdentity: DirectoryIdentity;
    try {
        currentIdentity = directoryIdentity(path);
    } catch {
        return { state: 'absent' };
    }
    if (identity === undefined) {
        identity = currentIdentity;
    } else if (!sameDirectoryIdentity(currentIdentity, identity)) {
        return { state: 'preserved', path };
    }
    let entries: readonly ReleaseProofOwnedEntry[];
    try {
        entries = expectedEntries ?? ownedPathEntries(path);
    } catch {
        return { state: 'preserved', path };
    }
    const quarantineParentIdentity = directoryIdentity(quarantineParent);
    const quarantineRoot = mkdtempSync(join(quarantineParent, `.${basename(path)}.cleanup-`));
    const quarantinePayload = join(quarantineRoot, 'tree');
    try {
        renameSync(path, quarantinePayload);
    } catch (error) {
        rmdirSync(quarantineRoot);
        let remaining: DirectoryIdentity;
        try {
            remaining = directoryIdentity(path);
        } catch {
            return { state: 'absent' };
        }
        if (!sameDirectoryIdentity(remaining, identity)) {
            return { state: 'preserved', path };
        }
        throw new Error(`owned path cleanup could not quarantine ${path}; preserved in place`, { cause: error });
    }
    const moved = directoryIdentity(quarantinePayload);
    if (!sameDirectoryIdentity(moved, identity)) {
        return { state: 'preserved', path: quarantinePayload };
    }
    const quarantineIdentity = directoryIdentity(quarantineRoot);
    let interpreter: string;
    try {
        interpreter = trustedAtomicRenameInterpreter();
    } catch (error) {
        throw new Error(`owned path cleanup has no trusted helper; preserved at ${quarantinePayload}`, {
            cause: error,
        });
    }
    const removed = spawnSync(
        interpreter,
        [
            '-I',
            '-S',
            '-c',
            OWNED_PATH_REMOVER,
            quarantineParent,
            basename(quarantineRoot),
            String(quarantineParentIdentity.dev),
            String(quarantineParentIdentity.ino),
            String(quarantineIdentity.dev),
            String(quarantineIdentity.ino),
            String(identity.dev),
            String(identity.ino),
        ],
        { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' }, input: JSON.stringify(entries) }
    );
    if (removed.status !== 0) {
        return { state: 'preserved', path: existsSync(quarantinePayload) ? quarantinePayload : quarantineRoot };
    }
    if (existsSync(quarantineRoot)) {
        return { state: 'preserved', path: quarantineRoot };
    }
    return { state: 'removed' };
}

export function assertOwnedPathCleanup(result: OwnedPathCleanupResult, label: string): void {
    if (result.state === 'preserved') {
        throw new Error(`${label} was replaced during cleanup; preserved at ${result.path}`);
    }
}

export function throwAfterOwnedPathCleanup(error: unknown, result: OwnedPathCleanupResult, label: string): never {
    if (result.state === 'preserved') {
        throw new Error(
            `${error instanceof Error ? error.message : String(error)}; ${label} replacement preserved at ${result.path}`,
            { cause: error }
        );
    }
    throw error;
}
