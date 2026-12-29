import {
    chmodSync,
    closeSync,
    mkdirSync,
    openSync,
    writeSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';

import type { ReadEntry } from 'tar';

import { readGzipTar } from '../releaseProofTar.ts';

import {
    archiveLimitError,
    archivePathContainsGitMetadata,
    archivePathIsUnsafe,
    normalizedArchivePath,
    type ArchiveEntry,
    type ArchiveLimits,
} from './archive-model.ts';
import { RELEASE_PROOF_ARCHIVE_LIMITS, RELEASE_PROOF_TYPE_LIMITS } from './contracts.ts';
import { directoryIdentity } from './directory-identity.ts';
import { isContained } from './paths.ts';
import { removeOwnedPath, throwAfterOwnedPathCleanup } from './publication-safety.ts';

type TarStreamState = {
    entries: ArchiveEntry[];
    totalBytes: number;
};

function tarEntryType(type: ReadEntry['type']): ArchiveEntry['type'] {
    if (type === 'File') {
        return 'file';
    }
    if (type === 'Directory') {
        return 'directory';
    }
    throw new Error(`unsupported TAR entry metadata: ${type}`);
}

function prepareTarEntry(
    entry: ReadEntry,
    state: TarStreamState,
    destination: string | undefined,
    limits: ArchiveLimits
): { output: number | undefined; outputPath: string | undefined; type: ArchiveEntry['type'] } {
    const type = tarEntryType(entry.type);
    const archivePath = normalizedArchivePath(entry.path);
    if (archivePath.split('/').filter(Boolean).length > limits.pathDepth) {
        throw archiveLimitError('a path exceeds the depth limit');
    }
    if (
        destination !== undefined &&
        (archivePathIsUnsafe(archivePath) || archivePathContainsGitMetadata(archivePath))
    ) {
        throw new Error('TAR entry path is unsafe for extraction');
    }
    if (entry.size > limits.entryBytes) {
        throw archiveLimitError('an entry exceeds the expanded-size limit');
    }
    state.entries.push({ path: archivePath, type, expandedBytes: entry.size, mode: entry.mode ?? 0 });
    if (state.entries.length > limits.entries) {
        throw archiveLimitError('entry count exceeds the limit');
    }
    let output: number | undefined;
    let outputPath: string | undefined;
    if (destination !== undefined && archivePath.length > 0) {
        outputPath = resolve(destination, ...archivePath.split('/'));
        if (!isContained(destination, outputPath)) {
            throw new Error('TAR entry path escapes the extraction root');
        }
        if (type === 'directory') {
            mkdirSync(outputPath, { recursive: true });
        } else {
            mkdirSync(dirname(outputPath), { recursive: true });
            output = openSync(outputPath, 'w', entry.mode ?? 0o644);
        }
    }
    return { output, outputPath, type };
}

async function writeTarEntryBody(
    entry: ReadEntry,
    output: number | undefined,
    state: TarStreamState,
    limits: ArchiveLimits
): Promise<void> {
    let actualBytes = 0;
    try {
        for await (const chunk of entry.body) {
            actualBytes += chunk.length;
            state.totalBytes += chunk.length;
            if (actualBytes > limits.entryBytes) {
                throw archiveLimitError('an entry exceeds the actual expanded-size limit');
            }
            if (state.totalBytes > limits.expandedBytes) {
                throw archiveLimitError('actual aggregate expanded bytes exceed the limit');
            }
            if (output !== undefined) {
                writeSync(output, chunk);
            }
        }
        if (actualBytes !== entry.size) {
            throw new Error('TAR entry expanded bytes do not match its header');
        }
    } finally {
        if (output !== undefined) {
            closeSync(output);
        }
    }
}

async function readTarEntry(
    entry: ReadEntry,
    state: TarStreamState,
    destination: string | undefined,
    limits: ArchiveLimits
): Promise<void> {
    const { output, outputPath, type } = prepareTarEntry(entry, state, destination, limits);
    await writeTarEntryBody(entry, output, state, limits);
    if (type === 'file' && outputPath !== undefined) {
        chmodSync(outputPath, (entry.mode ?? 0o644) & 0o777);
    }
}

async function streamTarArchive(
    path: string,
    destination?: string,
    limits: ArchiveLimits = RELEASE_PROOF_ARCHIVE_LIMITS
): Promise<ArchiveEntry[]> {
    const state: TarStreamState = { entries: [], totalBytes: 0 };
    const destinationIdentity = destination === undefined ? undefined : directoryIdentity(destination);
    try {
        await readGzipTar(path, Math.min(RELEASE_PROOF_TYPE_LIMITS.jsonBytes, limits.entryBytes), async (entry) => {
            await readTarEntry(entry, state, destination, limits);
        });
        return state.entries.filter((entry) => entry.path.length > 0);
    } catch (error) {
        if (destination !== undefined) {
            throwAfterOwnedPathCleanup(
                error,
                removeOwnedPath(destination, destinationIdentity),
                'TAR extraction destination'
            );
        }
        throw error;
    }
}

export async function tarEntries(path: string, errors: string[]): Promise<ArchiveEntry[]> {
    try {
        return await streamTarArchive(path);
    } catch (error) {
        errors.push(
            error instanceof Error ? `tar archive is unreadable: ${error.message}` : 'tar archive is unreadable'
        );
        return [];
    }
}

export async function extractTarArchive(path: string, destination: string): Promise<void> {
    try {
        await streamTarArchive(path, destination);
    } catch {
        throw new Error('tar archive extraction failed');
    }
}
