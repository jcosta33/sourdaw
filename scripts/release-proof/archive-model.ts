import { readSync } from 'node:fs';

import { RELEASE_PROOF_ARCHIVE_LIMITS } from './contracts.ts';

export type ArchiveEntry = {
    path: string;
    type: 'file' | 'directory' | 'symlink';
    expandedBytes: number;
    mode: number;
};

export type ArchiveLimits = {
    entries: number;
    pathDepth: number;
    entryBytes: number;
    expandedBytes: number;
    candidateFileBytes: number;
};

export type ZipArchiveRead = {
    entries: ArchiveEntry[];
    hashes: Map<string, string>;
    linkTargets: Map<string, Buffer>;
};

export function archiveLimitError(message: string): Error {
    return new Error(`release archive limit exceeded: ${message}`);
}

function validateArchiveEntryBounds(
    entries: readonly ArchiveEntry[],
    label: string,
    errors: string[],
    limits: ArchiveLimits = RELEASE_PROOF_ARCHIVE_LIMITS
): void {
    if (entries.length === 0) {
        errors.push(`${label} is empty`);
        return;
    }
    if (entries.length > limits.entries) {
        errors.push(`${label} exceeds the entry count limit`);
    }
    let total = 0;
    for (const entry of entries) {
        const depth = entry.path.split('/').filter(Boolean).length;
        if (depth > limits.pathDepth) {
            errors.push(`${label} contains a path exceeding the depth limit`);
        }
        if (entry.expandedBytes > limits.entryBytes) {
            errors.push(`${label} contains an entry exceeding the expanded-size limit`);
        }
        total += entry.expandedBytes;
        if (total > limits.expandedBytes) {
            errors.push(`${label} exceeds the aggregate expanded-size limit`);
            break;
        }
    }
}

export function normalizedArchivePath(path: string): string {
    return path.replace(/^\.\//u, '').replace(/\/$/u, '');
}

export function archivePathIsUnsafe(path: string): boolean {
    return path.startsWith('/') || path.includes('\\') || path.split('/').includes('..');
}

export function archivePathContainsGitMetadata(path: string): boolean {
    return path.split('/').some((segment) => segment.toLowerCase() === '.git');
}

export function readZipBuffer(descriptor: number, length: number, position: number): Buffer | undefined {
    const value = Buffer.alloc(length);
    return readSync(descriptor, value, 0, length, position) === length ? value : undefined;
}

export function validateArchivePaths(
    entries: readonly ArchiveEntry[],
    label: string,
    errors: string[],
    rejectGitMetadata = false
): void {
    validateArchiveEntryBounds(entries, label, errors);
    const paths = entries.map((entry) => entry.path);
    if (paths.some(archivePathIsUnsafe)) {
        errors.push(`${label} contains an unsafe path`);
    }
    if (rejectGitMetadata && paths.some(archivePathContainsGitMetadata)) {
        errors.push(`${label} contains repository metadata`);
    }
    if (new Set(paths).size !== paths.length) {
        errors.push(`${label} contains duplicate paths`);
    }
}

export function archiveHasPath(entries: readonly ArchiveEntry[], required: string): boolean {
    return entries.some((entry) => entry.path === required || entry.path.endsWith(`/${required}`));
}
