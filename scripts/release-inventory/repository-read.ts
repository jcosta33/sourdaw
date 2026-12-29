import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    closeSync,
    constants,
    fstatSync,
    lstatSync,
    openSync,
    readFileSync,
    readlinkSync,
    readSync,
    readdirSync,
    realpathSync,
    statSync,
    type BigIntStats,
} from 'node:fs';
import { posix, relative, resolve, win32 } from 'node:path';

import { parseJsonWithUniqueKeys } from '../strictJson.ts';
import {
    RELEASE_INVENTORY_READ_LIMITS,
    RepositoryFileReadLimitError,
    type OpenRepositoryRegularFile,
    type ReleaseInventory,
    type RepositoryReadBudget,
    type RepositorySnapshotFileReader,
} from './contracts.ts';

export const repositorySnapshotFileReader: RepositorySnapshotFileReader = {
    open: (path, flags) => openSync(path, flags),
    noFollowFlag: () => Reflect.get(constants, 'O_NOFOLLOW'),
    read: (descriptor, buffer, offset, length, position) => readSync(descriptor, buffer, offset, length, position),
};

function boundedReadLimit(requested: number | undefined, maximum: number): number {
    if (requested === undefined || !Number.isSafeInteger(requested)) {
        return maximum;
    }
    return Math.max(0, Math.min(requested, maximum));
}

export function repositoryReadBudget(readFile: RepositorySnapshotFileReader): RepositoryReadBudget {
    return {
        remaining: boundedReadLimit(
            readFile.aggregateByteLimit,
            RELEASE_INVENTORY_READ_LIMITS.repositoryAggregateBytes
        ),
    };
}

export function readReleaseInventoryContents(
    root: string,
    readFile: RepositorySnapshotFileReader = repositorySnapshotFileReader
): string {
    const inventoryPath = resolve(root, 'release/open-source-inventory.json');
    try {
        return readRepositoryRegularBuffer(
            realpathSync(root),
            inventoryPath,
            readFile,
            { remaining: RELEASE_INVENTORY_READ_LIMITS.inventoryBytes },
            RELEASE_INVENTORY_READ_LIMITS.inventoryBytes
        ).toString('utf8');
    } catch (error) {
        if (error instanceof RepositoryFileReadLimitError) {
            throw new TypeError('release inventory exceeds the per-file byte limit', { cause: error });
        }
        throw new Error(`release inventory cannot be read safely: ${inventoryPath}`, { cause: error });
    }
}

export function readReleaseInventory(
    root: string,
    readFile: RepositorySnapshotFileReader = repositorySnapshotFileReader
): ReleaseInventory {
    const inventoryPath = resolve(root, 'release/open-source-inventory.json');
    const contents = readReleaseInventoryContents(root, readFile);
    return parseJsonWithUniqueKeys<ReleaseInventory>(contents, inventoryPath);
}

export function sortedUnique(values: string[]): string[] {
    return [...new Set(values)].sort();
}

export function fileSha256(path: string): string {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function isSemanticSha256Label(value: string): boolean {
    return value.startsWith('@');
}

function isByteCountPrefixedRemoteArtifact(value: string): boolean {
    return /^(?:bytes:)?[0-9]+:/u.test(value);
}

function isUriLikeDigestLabel(value: string): boolean {
    return /^[a-z][a-z0-9+.+-]*:/iu.test(value);
}

function isWindowsPathLikeDigestLabel(value: string): boolean {
    return value.includes('\\') || win32.isAbsolute(value) || /^[A-Za-z]:/u.test(value);
}

export function pathAddressedSha256(value: string): { path: string; sha256: string } | undefined {
    const match = /^sha256:([0-9a-f]{64}):(.+)$/u.exec(value);
    const sha256 = match?.[1];
    const path = match?.[2];
    if (
        sha256 === undefined ||
        path === undefined ||
        isSemanticSha256Label(path) ||
        isByteCountPrefixedRemoteArtifact(path) ||
        (isUriLikeDigestLabel(path) && !isWindowsPathLikeDigestLabel(path))
    ) {
        return undefined;
    }
    return { path, sha256 };
}

export function isCanonicalPathAddress(path: string): boolean {
    return (
        !path.includes('\\') &&
        !path.includes('\0') &&
        !/^[A-Za-z]:/u.test(path) &&
        !posix.isAbsolute(path) &&
        !win32.isAbsolute(path) &&
        path !== '.' &&
        path !== '..' &&
        !path.startsWith('../') &&
        !path.includes('/../') &&
        !path.endsWith('/..') &&
        !path.endsWith('/') &&
        posix.normalize(path) === path
    );
}

export function pathEscapesRoot(rootRealPath: string, realPath: string): boolean {
    const relativePath = relative(rootRealPath, realPath);
    return (
        relativePath === '..' ||
        relativePath.startsWith('../') ||
        relativePath.startsWith('..\\') ||
        posix.isAbsolute(relativePath) ||
        win32.isAbsolute(relativePath)
    );
}

function sameRepositoryFileIdentity(left: BigIntStats, right: BigIntStats): boolean {
    return left.dev === right.dev && left.ino === right.ino;
}

function pathMatchesOpenedRepositoryRegularFile(
    rootRealPath: string,
    absolutePath: string,
    opened: BigIntStats
): boolean {
    if (!opened.isFile() || opened.nlink !== 1n) {
        return false;
    }
    const pathMetadata = lstatSync(absolutePath, { bigint: true });
    if (
        !pathMetadata.isFile() ||
        pathMetadata.nlink !== 1n ||
        pathMetadata.size !== opened.size ||
        !sameRepositoryFileIdentity(pathMetadata, opened)
    ) {
        return false;
    }
    const realPath = realpathSync(absolutePath);
    if (pathEscapesRoot(rootRealPath, realPath)) {
        return false;
    }
    const resolved = statSync(realPath, { bigint: true });
    return resolved.nlink === 1n && resolved.size === opened.size && sameRepositoryFileIdentity(resolved, opened);
}

function openRepositoryRegularFile(
    rootRealPath: string,
    absolutePath: string,
    readFile: RepositorySnapshotFileReader
): OpenRepositoryRegularFile {
    let fileDescriptor: number | undefined;
    try {
        const noFollowFlag =
            readFile.noFollowFlag === undefined ? Reflect.get(constants, 'O_NOFOLLOW') : readFile.noFollowFlag();
        if (typeof noFollowFlag !== 'number' || noFollowFlag === 0) {
            throw new Error(`no-follow open is unavailable: ${absolutePath}`);
        }
        const beforeOpen = lstatSync(absolutePath, { bigint: true });
        if (!beforeOpen.isFile() || beforeOpen.nlink !== 1n) {
            throw new Error(`not a regular file: ${absolutePath}`);
        }
        fileDescriptor = (readFile.open ?? openSync)(absolutePath, constants.O_RDONLY | noFollowFlag);
        const opened = fstatSync(fileDescriptor, { bigint: true });
        if (!opened.isFile() || opened.nlink !== 1n) {
            throw new Error(`not a regular file: ${absolutePath}`);
        }
        if (
            !sameRepositoryFileIdentity(opened, beforeOpen) ||
            !pathMatchesOpenedRepositoryRegularFile(rootRealPath, absolutePath, opened)
        ) {
            throw new Error(`path changed while opening: ${absolutePath}`);
        }
        return { descriptor: fileDescriptor, opened };
    } catch (error) {
        if (fileDescriptor !== undefined) {
            closeSync(fileDescriptor);
        }
        throw error;
    }
}

function assertRepositoryRegularFileUnchanged(
    rootRealPath: string,
    absolutePath: string,
    opened: BigIntStats,
    descriptor: number
): void {
    const closed = fstatSync(descriptor, { bigint: true });
    if (
        !sameRepositoryFileIdentity(closed, opened) ||
        closed.size !== opened.size ||
        closed.mtimeNs !== opened.mtimeNs ||
        closed.ctimeNs !== opened.ctimeNs ||
        !pathMatchesOpenedRepositoryRegularFile(rootRealPath, absolutePath, closed)
    ) {
        throw new Error(`path changed while reading: ${absolutePath}`);
    }
}

function readBoundedRepositoryDescriptor(
    file: OpenRepositoryRegularFile,
    readFile: RepositorySnapshotFileReader,
    budget: RepositoryReadBudget,
    maxBytes: number
): Buffer {
    const limit = boundedReadLimit(readFile.fileByteLimit, maxBytes);
    if (file.opened.size > BigInt(limit)) {
        throw new RepositoryFileReadLimitError('file');
    }
    if (file.opened.size > BigInt(budget.remaining)) {
        throw new RepositoryFileReadLimitError('aggregate');
    }
    if (file.opened.size === 0n) {
        return Buffer.alloc(0);
    }
    const chunks: Buffer[] = [];
    const chunk = Buffer.allocUnsafe(
        Math.min(RELEASE_INVENTORY_READ_LIMITS.chunkBytes, limit + 1, budget.remaining + 1)
    );
    let position = 0;
    for (;;) {
        const observed = fstatSync(file.descriptor, { bigint: true });
        if (observed.size > BigInt(limit)) {
            throw new RepositoryFileReadLimitError('file');
        }
        if (observed.size > BigInt(position + budget.remaining)) {
            throw new RepositoryFileReadLimitError('aggregate');
        }
        const readLength = Math.min(chunk.length, limit - position + 1, budget.remaining + 1);
        const bytesRead = (readFile.read ?? readSync)(file.descriptor, chunk, 0, readLength, position);
        if (bytesRead === 0) {
            if (BigInt(position) !== file.opened.size) {
                throw new Error(`unexpected early EOF while reading repository file descriptor`);
            }
            break;
        }
        if (position + bytesRead > limit) {
            throw new RepositoryFileReadLimitError('file');
        }
        if (bytesRead > budget.remaining) {
            throw new RepositoryFileReadLimitError('aggregate');
        }
        chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
        position += bytesRead;
        budget.remaining -= bytesRead;
    }
    return Buffer.concat(chunks, position);
}

export function readRepositoryRegularBuffer(
    rootRealPath: string,
    absolutePath: string,
    readFile: RepositorySnapshotFileReader,
    budget: RepositoryReadBudget,
    maxBytes = RELEASE_INVENTORY_READ_LIMITS.repositoryFileBytes
): Buffer {
    const file = openRepositoryRegularFile(rootRealPath, absolutePath, readFile);
    try {
        const contents = readBoundedRepositoryDescriptor(file, readFile, budget, maxBytes);
        assertRepositoryRegularFileUnchanged(rootRealPath, absolutePath, file.opened, file.descriptor);
        return contents;
    } finally {
        closeSync(file.descriptor);
    }
}

type RepositoryRegularFileOpen =
    | { status: 'opened'; file: OpenRepositoryRegularFile }
    | { status: 'unavailable' };

function tryOpenRepositoryRegularFile(
    rootRealPath: string,
    absolutePath: string,
    readFile: RepositorySnapshotFileReader
): RepositoryRegularFileOpen {
    try {
        return { status: 'opened', file: openRepositoryRegularFile(rootRealPath, absolutePath, readFile) };
    } catch {
        return { status: 'unavailable' };
    }
}

export function readRepositoryRegularText(
    rootRealPath: string,
    absolutePath: string,
    readFile: RepositorySnapshotFileReader,
    budget: RepositoryReadBudget
): string | undefined {
    const opened = tryOpenRepositoryRegularFile(rootRealPath, absolutePath, readFile);
    if (opened.status === 'unavailable') {
        return undefined;
    }
    const file = opened.file;
    try {
        const contents = readBoundedRepositoryDescriptor(
            file,
            readFile,
            budget,
            RELEASE_INVENTORY_READ_LIMITS.repositoryFileBytes
        ).toString('utf8');
        assertRepositoryRegularFileUnchanged(rootRealPath, absolutePath, file.opened, file.descriptor);
        return contents;
    } catch (error) {
        if (error instanceof RepositoryFileReadLimitError) {
            throw error;
        }
        return undefined;
    } finally {
        closeSync(file.descriptor);
    }
}

export function directorySha256(root: string, directory: string): string {
    const absoluteRoot = resolve(root, directory);
    const files: string[] = [];
    const visit = (path: string): void => {
        for (const entry of readdirSync(path, { withFileTypes: true })) {
            const child = resolve(path, entry.name);
            if (entry.isDirectory()) {
                visit(child);
            } else if (entry.isFile()) {
                files.push(child);
            }
        }
    };
    visit(absoluteRoot);
    const hash = createHash('sha256');
    for (const file of files.sort()) {
        hash.update(relative(absoluteRoot, file).replaceAll('\\', '/'));
        hash.update('\0');
        hash.update(readFileSync(file));
        hash.update('\0');
    }
    return hash.digest('hex');
}

export function trackedFiles(root: string, pathspecs: readonly string[]): string[] {
    return execFileSync('git', ['ls-files', '-z', '--', ...pathspecs], {
        cwd: root,
        encoding: 'utf8',
    })
        .split('\0')
        .filter(Boolean)
        .sort();
}

type GitTreeEntry = {
    mode: string;
    object: string;
    path: string;
    stage?: string;
};

function malformedGitRecord(command: string, entry: string): never {
    throw new Error(`malformed ${command} record: ${JSON.stringify(entry)}`);
}

function parseGitTreeEntry(entry: string): GitTreeEntry {
    const tab = entry.indexOf('\t');
    if (tab <= 0 || tab === entry.length - 1) {
        return malformedGitRecord('git ls-tree', entry);
    }

    const fields = entry.slice(0, tab).split(' ');
    const mode = fields[0];
    const type = fields[1];
    const object = fields[2];
    if (fields.length !== 3 || mode === undefined || type === undefined || object === undefined) {
        return malformedGitRecord('git ls-tree', entry);
    }
    if (mode.length === 0 || type.length === 0 || object.length === 0) {
        return malformedGitRecord('git ls-tree', entry);
    }

    return { mode, object, path: entry.slice(tab + 1) };
}

function parseGitIndexEntry(entry: string): GitTreeEntry {
    const tab = entry.indexOf('\t');
    if (tab <= 0 || tab === entry.length - 1) {
        return malformedGitRecord('git ls-files --stage', entry);
    }

    const fields = entry.slice(0, tab).split(' ');
    const mode = fields[0];
    const object = fields[1];
    const stage = fields[2];
    if (
        fields.length !== 3 ||
        mode === undefined ||
        object === undefined ||
        stage === undefined ||
        mode.length === 0 ||
        object.length === 0 ||
        !/^\d+$/u.test(stage)
    ) {
        return malformedGitRecord('git ls-files --stage', entry);
    }

    return { mode, object, path: entry.slice(tab + 1), stage };
}
function gitTreeEntries(root: string, path: string): GitTreeEntry[] {
    return execFileSync('git', ['ls-tree', '-rz', 'HEAD', '--', path], {
        cwd: root,
        encoding: 'utf8',
    })
        .split('\0')
        .filter(Boolean)
        .map(parseGitTreeEntry);
}

function gitIndexEntries(root: string, path: string): GitTreeEntry[] {
    return execFileSync('git', ['ls-files', '--stage', '-z', '--', path], {
        cwd: root,
        encoding: 'utf8',
    })
        .split('\0')
        .filter(Boolean)
        .map(parseGitIndexEntry);
}

function gitBlob(root: string, object: string): Buffer {
    return execFileSync('git', ['cat-file', 'blob', object], { cwd: root });
}

function assertCanonicalGrandBouleProviderPolicySymlink(root: string, path: string): void {
    const indexEntries = gitIndexEntries(root, path).filter((entry) => entry.path === path);
    if (indexEntries.length === 0) {
        throw new Error(`Grand Boule provider-policy symlink is not tracked: ${path}`);
    }
    if (indexEntries.length !== 1) {
        throw new Error(`Grand Boule provider-policy symlink index must contain exactly one stage-0 entry: ${path}`);
    }
    const indexEntry = indexEntries[0]!;
    if (indexEntry.stage !== '0') {
        throw new Error(`Grand Boule provider-policy symlink index must contain exactly one stage-0 entry: ${path}`);
    }
    if (indexEntry.mode !== '120000') {
        throw new Error(`Grand Boule provider-policy symlink is not tracked as a symlink: ${path}`);
    }

    const committedEntry = gitTreeEntries(root, path).find((entry) => entry.path === path);
    if (committedEntry === undefined) {
        throw new Error(`Grand Boule provider-policy symlink is not committed: ${path}`);
    }
    if (committedEntry.mode !== '120000') {
        throw new Error(`Grand Boule provider-policy symlink commit is not a symlink: ${path}`);
    }
    if (!gitBlob(root, committedEntry.object).equals(Buffer.from('AGENTS.md'))) {
        throw new Error(`Grand Boule provider-policy symlink commit target is not AGENTS.md: ${path}`);
    }
    if (!gitBlob(root, indexEntry.object).equals(Buffer.from('AGENTS.md'))) {
        throw new Error(`Grand Boule provider-policy symlink index target is not AGENTS.md: ${path}`);
    }

    const absolutePath = resolve(root, path);
    let before;
    try {
        before = lstatSync(absolutePath);
    } catch {
        throw new Error(`Grand Boule provider-policy symlink checkout is missing: ${path}`);
    }
    if (!before.isSymbolicLink() || readlinkSync(absolutePath) !== 'AGENTS.md') {
        throw new Error(`Grand Boule provider-policy symlink checkout target is not AGENTS.md: ${path}`);
    }
    const after = lstatSync(absolutePath);
    if (!after.isSymbolicLink() || before.dev !== after.dev || before.ino !== after.ino) {
        throw new Error(`Grand Boule provider-policy symlink checkout changed while checking: ${path}`);
    }
}

export function assertCanonicalGrandBouleProviderPolicySymlinks(root: string, paths: readonly string[]): void {
    for (const path of paths) {
        assertCanonicalGrandBouleProviderPolicySymlink(root, path);
    }
}

function trackedFilesSha256(
    root: string,
    files: readonly string[],
    readFile: RepositorySnapshotFileReader = repositorySnapshotFileReader,
    budget: RepositoryReadBudget = repositoryReadBudget(readFile)
): string {
    const hash = createHash('sha256');
    const rootRealPath = realpathSync(root);
    for (const file of files) {
        const absolutePath = resolve(root, file);
        try {
            lstatSync(absolutePath);
        } catch {
            throw new Error(`Grand Boule release source is missing: ${file}`);
        }
        hash.update(file);
        hash.update('\0');
        try {
            hash.update(readRepositoryRegularBuffer(rootRealPath, absolutePath, readFile, budget));
        } catch {
            throw new Error(`Grand Boule release source is unsafe: ${file}`);
        }
        hash.update('\0');
    }
    return hash.digest('hex');
}

export function trackedSetSha256(
    root: string,
    pathspecs: readonly string[],
    readFile: RepositorySnapshotFileReader = repositorySnapshotFileReader,
    budget: RepositoryReadBudget = repositoryReadBudget(readFile)
): string {
    const files = trackedFiles(root, pathspecs);
    if (files.length === 0) {
        throw new Error(`Grand Boule release source boundary has no tracked files: ${pathspecs.join(', ')}`);
    }
    return trackedFilesSha256(root, files, readFile, budget);
}
