import { createHash, type Hash } from 'node:crypto';
import {
    chmodSync,
    closeSync,
    mkdirSync,
    openSync,
    readSync,
    statSync,
    symlinkSync,
    writeSync,
} from 'node:fs';
import { dirname, posix, resolve } from 'node:path';

import { Unzip, UnzipInflate, type FlateError, type UnzipFile } from 'fflate';

import {
    archiveLimitError,
    archivePathContainsGitMetadata,
    archivePathIsUnsafe,
    normalizedArchivePath,
    type ArchiveEntry,
    type ArchiveLimits,
    type ZipArchiveRead,
} from './archive-model.ts';
import { HASH_CHUNK_BYTES, RELEASE_PROOF_ARCHIVE_LIMITS } from './contracts.ts';
import { directoryIdentity } from './directory-identity.ts';
import { isContained } from './paths.ts';
import { removeOwnedPath, throwAfterOwnedPathCleanup } from './publication-safety.ts';

type ZipStreamOptions = {
    destination?: string;
    hashFiles?: boolean;
    rejectGitMetadata?: boolean;
    limits?: ArchiveLimits;
};

type ZipArchiveState = {
    aggregateBytes: number;
    declaredByPath: ReadonlyMap<string, ArchiveEntry>;
    entries: ArchiveEntry[];
    failure: Error | undefined;
    hashes: Map<string, string>;
    linkTargets: Map<string, Buffer>;
    limits: ArchiveLimits;
    options: ZipStreamOptions;
    outputs: Set<number>;
    seen: Set<string>;
};

type ZipEntryState = {
    actualBytes: number;
    declared: ArchiveEntry;
    hash: Hash | undefined;
    output: number | undefined;
    outputPath: string | undefined;
    path: string;
    targetChunks: Buffer[];
};

function zipArchiveState(
    declaredEntries: readonly ArchiveEntry[],
    options: ZipStreamOptions
): ZipArchiveState {
    return {
        aggregateBytes: 0,
        declaredByPath: new Map(declaredEntries.map((entry) => [entry.path, entry])),
        entries: [],
        failure: undefined,
        hashes: new Map(),
        linkTargets: new Map(),
        limits: options.limits ?? RELEASE_PROOF_ARCHIVE_LIMITS,
        options,
        outputs: new Set(),
        seen: new Set(),
    };
}

function startZipEntry(file: UnzipFile, state: ZipArchiveState): ZipEntryState {
    const path = normalizedArchivePath(file.name);
    const declared = state.declaredByPath.get(path);
    if (path.length === 0 || archivePathIsUnsafe(path)) {
        throw new Error('ZIP local entry path is unsafe');
    }
    if (state.options.rejectGitMetadata === true && archivePathContainsGitMetadata(path)) {
        throw new Error('ZIP local entry contains repository metadata');
    }
    if (path.split('/').length > state.limits.pathDepth) {
        throw archiveLimitError('an actual path exceeds the depth limit');
    }
    if (declared === undefined || state.seen.has(path)) {
        throw new Error('ZIP local entries do not match the central directory');
    }
    if ((file.name.endsWith('/') ? 'directory' : declared.type) !== declared.type) {
        throw new Error('ZIP local entry type does not match the central directory');
    }
    state.seen.add(path);
    if (state.seen.size > state.limits.entries) {
        throw archiveLimitError('actual entry count exceeds the limit');
    }
    const hash =
        state.options.hashFiles === true && declared.type === 'file' ? createHash('sha256') : undefined;
    const targetChunks: Buffer[] = [];
    let output: number | undefined;
    let outputPath: string | undefined;
    if (state.options.destination !== undefined) {
        outputPath = resolve(state.options.destination, ...path.split('/'));
        if (!isContained(state.options.destination, outputPath)) {
            throw new Error('ZIP entry escapes the extraction root');
        }
        if (declared.type === 'directory') {
            mkdirSync(outputPath, { recursive: true });
        } else if (declared.type === 'file') {
            mkdirSync(dirname(outputPath), { recursive: true });
            output = openSync(outputPath, 'w', declared.mode === 0 ? 0o644 : declared.mode);
            state.outputs.add(output);
        }
    }
    return { actualBytes: 0, declared, hash, output, outputPath, path, targetChunks };
}

function assertZipChunkLimits(entry: ZipEntryState, data: Uint8Array, state: ZipArchiveState): void {
    if (entry.actualBytes > state.limits.entryBytes) {
        throw archiveLimitError('an entry exceeds the actual expanded-size limit');
    }
    if (state.aggregateBytes > state.limits.expandedBytes) {
        throw archiveLimitError('actual aggregate expanded bytes exceed the limit');
    }
    if (entry.declared.type === 'directory' && data.length > 0) {
        throw new Error('ZIP directory entry contains data');
    }
}

function writeZipChunk(entry: ZipEntryState, data: Uint8Array): void {
    entry.hash?.update(data);
    if (entry.declared.type === 'symlink' && data.length > 0) {
        if (entry.actualBytes > 8192) {
            throw archiveLimitError('a symbolic link target exceeds the limit');
        }
        entry.targetChunks.push(Buffer.from(data));
    }
    if (entry.output !== undefined && data.length > 0) {
        writeSync(entry.output, data);
    }
}

function finalizeZipEntry(file: UnzipFile, entry: ZipEntryState, state: ZipArchiveState): void {
    if (
        entry.actualBytes !== entry.declared.expandedBytes ||
        (file.originalSize !== undefined && entry.actualBytes !== file.originalSize)
    ) {
        throw new Error('ZIP entry expanded bytes do not match its declarations');
    }
    if (entry.output !== undefined) {
        closeSync(entry.output);
        state.outputs.delete(entry.output);
        if (entry.outputPath !== undefined) {
            chmodSync(entry.outputPath, entry.declared.mode === 0 ? 0o644 : entry.declared.mode);
        }
    }
    state.entries.push({ ...entry.declared, expandedBytes: entry.actualBytes });
    if (entry.hash !== undefined) {
        state.hashes.set(entry.path, entry.hash.digest('hex'));
    }
    if (entry.declared.type === 'symlink') {
        state.linkTargets.set(entry.path, Buffer.concat(entry.targetChunks, entry.actualBytes));
    }
}

function receiveZipEntryData(
    error: FlateError | null,
    data: Uint8Array,
    final: boolean,
    file: UnzipFile,
    entry: ZipEntryState,
    state: ZipArchiveState
): void {
    if (state.failure !== undefined) {
        return;
    }
    try {
        if (error !== null) {
            throw error;
        }
        entry.actualBytes += data.length;
        state.aggregateBytes += data.length;
        assertZipChunkLimits(entry, data, state);
        writeZipChunk(entry, data);
        if (!final) {
            return;
        }
        finalizeZipEntry(file, entry, state);
    } catch (error) {
        state.failure = error instanceof Error ? error : new Error(String(error));
        file.terminate();
    }
}

function beginZipEntry(file: UnzipFile, state: ZipArchiveState): void {
    if (state.failure !== undefined) {
        file.terminate();
        return;
    }
    try {
        const entry = startZipEntry(file, state);
        file.ondata = (error, data, final) => {
            receiveZipEntryData(error, data, final, file, entry, state);
        };
        file.start();
    } catch (error) {
        state.failure = error instanceof Error ? error : new Error(String(error));
        file.terminate();
    }
}

function transferZipArchive(archive: string, unzip: Unzip, state: ZipArchiveState): void {
    const descriptor = openSync(archive, 'r');
    try {
        const size = statSync(archive).size;
        let position = 0;
        while (position < size) {
            const chunk = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, size - position));
            const bytesRead = readSync(descriptor, chunk, 0, chunk.length, position);
            if (bytesRead === 0) {
                throw new Error('ZIP archive is truncated');
            }
            unzip.push(chunk.subarray(0, bytesRead), position + bytesRead === size);
            if (state.failure !== undefined) {
                throw state.failure;
            }
            position += bytesRead;
        }
    } finally {
        closeSync(descriptor);
    }
}

export function streamZipArchive(
    archive: string,
    declaredEntries: readonly ArchiveEntry[],
    options: ZipStreamOptions = {}
): ZipArchiveRead {
    const state = zipArchiveState(declaredEntries, options);
    const destinationIdentity = options.destination === undefined ? undefined : directoryIdentity(options.destination);
    try {
        const unzip = new Unzip((file) => beginZipEntry(file, state));
        unzip.register(UnzipInflate);
        transferZipArchive(archive, unzip, state);
        if (state.failure !== undefined) {
            throw state.failure;
        }
        if (state.seen.size !== declaredEntries.length || state.entries.length !== declaredEntries.length) {
            throw new Error('ZIP local entries do not match the central directory');
        }
        return { entries: state.entries, hashes: state.hashes, linkTargets: state.linkTargets };
    } catch (error) {
        if (options.destination !== undefined) {
            throwAfterOwnedPathCleanup(
                error,
                removeOwnedPath(options.destination, destinationIdentity),
                'ZIP extraction destination'
            );
        }
        throw error;
    } finally {
        for (const output of state.outputs) {
            closeSync(output);
        }
    }
}

export function validateZipLinks(
    entries: readonly ArchiveEntry[],
    targets: ReadonlyMap<string, Buffer>,
    label: string,
    allowContainedLinks: boolean,
    errors: string[]
): void {
    const links = new Map<string, string>();
    for (const entry of entries) {
        if (entry.type !== 'symlink') {
            continue;
        }
        if (!allowContainedLinks) {
            errors.push(`${label} contains a symbolic link: ${entry.path}`);
            continue;
        }
        const targetBytes = targets.get(entry.path);
        const target = targetBytes?.toString('utf8');
        if (
            target === undefined ||
            target.length === 0 ||
            target.includes('\0') ||
            target.includes('\\') ||
            posix.isAbsolute(target)
        ) {
            errors.push(`${label} symbolic link ${entry.path} has an unsafe target`);
            continue;
        }
        const resolved = posix.normalize(posix.join(posix.dirname(entry.path), target));
        if (resolved === '..' || resolved.startsWith('../')) {
            errors.push(`${label} symbolic link ${entry.path} escapes the package`);
            continue;
        }
        links.set(entry.path, resolved);
    }
    for (const entry of links.keys()) {
        const visited = new Set<string>([entry]);
        let target = links.get(entry);
        while (target !== undefined && links.has(target)) {
            if (visited.has(target)) {
                errors.push(`${label} symbolic link ${entry} forms a cycle`);
                break;
            }
            visited.add(target);
            target = links.get(target);
        }
    }
}

export function materializeZipLinks(destination: string, targets: ReadonlyMap<string, Buffer>): void {
    for (const [path, targetBytes] of targets) {
        const output = resolve(destination, ...path.split('/'));
        mkdirSync(dirname(output), { recursive: true });
        symlinkSync(targetBytes.toString('utf8'), output);
    }
}
