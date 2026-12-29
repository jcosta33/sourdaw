import { closeSync, openSync, statSync } from 'node:fs';

import {
    archiveLimitError,
    readZipBuffer,
    type ArchiveEntry,
    type ArchiveLimits,
} from './archive-model.ts';
import { RELEASE_PROOF_ARCHIVE_LIMITS } from './contracts.ts';

type ZipDirectoryFields = {
    centralBytes: number;
    centralDisk: number;
    centralOffset: number;
    disk: number;
    endOffset: number;
    entriesOnDisk: number;
    entryCount: number;
    tailLength: number;
};

type ZipCentralDirectory = {
    centralBytes: number;
    centralOffset: number;
    entryCount: number;
};

function zipDirectoryFields(tail: Buffer): ZipDirectoryFields {
    let endOffset = -1;
    for (let offset = tail.length - 22; offset >= 0; offset -= 1) {
        if (tail.readUInt32LE(offset) === 0x06054b50) {
            endOffset = offset;
            break;
        }
    }
    if (endOffset === -1 || tail.readUInt16LE(endOffset + 20) !== tail.length - endOffset - 22) {
        throw new Error('end of central directory is invalid');
    }
    return {
        centralBytes: tail.readUInt32LE(endOffset + 12),
        centralDisk: tail.readUInt16LE(endOffset + 6),
        centralOffset: tail.readUInt32LE(endOffset + 16),
        disk: tail.readUInt16LE(endOffset + 4),
        endOffset,
        entriesOnDisk: tail.readUInt16LE(endOffset + 8),
        entryCount: tail.readUInt16LE(endOffset + 10),
        tailLength: tail.length,
    };
}

function validateZipDirectoryFields(fields: ZipDirectoryFields, size: number, limits: ArchiveLimits): void {
    if (
        fields.disk !== 0 ||
        fields.centralDisk !== 0 ||
        fields.entriesOnDisk !== fields.entryCount ||
        fields.entryCount === 0xffff ||
        fields.centralBytes === 0xffffffff ||
        fields.centralOffset === 0xffffffff
    ) {
        throw new Error('ZIP64 and multi-disk metadata are unsupported');
    }
    if (fields.entryCount > limits.entries) {
        throw archiveLimitError('entry count exceeds the limit');
    }
    if (
        fields.centralBytes > limits.entries * 4096 ||
        fields.centralOffset + fields.centralBytes > size ||
        fields.centralOffset + fields.centralBytes > size - fields.tailLength + fields.endOffset
    ) {
        throw new Error('central directory is outside the archive bounds');
    }
}

function zipEntryPath(
    descriptor: number,
    position: number,
    pathLength: number,
    flags: number
): { archivePath: string; rawPath: string } {
    const bytes = readZipBuffer(descriptor, pathLength, position);
    if (
        bytes === undefined ||
        bytes.includes(0) ||
        ((flags & 0x800) === 0 && bytes.some((value) => value > 0x7f))
    ) {
        throw new Error('unsupported ZIP entry filename metadata');
    }
    const rawPath = bytes.toString('utf8');
    return { archivePath: rawPath.replace(/^\.\//u, '').replace(/\/$/u, ''), rawPath };
}

function zipEntryType(madeBy: number, modeType: number, rawPath: string): ArchiveEntry['type'] | undefined {
    if (madeBy === 3 && modeType === 0o120000) {
        return 'symlink';
    }
    if (madeBy === 3 && modeType !== 0 && modeType !== 0o100000 && modeType !== 0o040000) {
        return undefined;
    }
    if (modeType === 0o040000 || rawPath.endsWith('/')) {
        return 'directory';
    }
    return 'file';
}

function readCentralDirectoryEntry(
    descriptor: number,
    position: number,
    centralEnd: number,
    limits: ArchiveLimits
): { entry: ArchiveEntry; entryLength: number; expandedBytes: number } {
    const header = readZipBuffer(descriptor, 46, position);
    if (header === undefined || header.readUInt32LE(0) !== 0x02014b50) {
        throw new Error('central directory entry is truncated');
    }
    const flags = header.readUInt16LE(8);
    const method = header.readUInt16LE(10);
    const expandedBytes = header.readUInt32LE(24);
    const pathLength = header.readUInt16LE(28);
    const extraLength = header.readUInt16LE(30);
    const commentLength = header.readUInt16LE(32);
    const madeBy = header.readUInt16LE(4) >> 8;
    const attributes = header.readUInt32LE(38);
    const entryLength = 46 + pathLength + extraLength + commentLength;
    if (
        pathLength === 0 ||
        position + entryLength > centralEnd ||
        flags & 0x1 ||
        (method !== 0 && method !== 8) ||
        expandedBytes === 0xffffffff
    ) {
        throw new Error('unsupported ZIP entry metadata');
    }
    const { archivePath, rawPath } = zipEntryPath(descriptor, position + 46, pathLength, flags);
    const mode = attributes >>> 16;
    const type = zipEntryType(madeBy, mode & 0o170000, rawPath);
    if (type === undefined) {
        throw new Error('unsupported ZIP entry metadata');
    }
    if (expandedBytes > limits.entryBytes) {
        throw archiveLimitError('an entry exceeds the expanded-size limit');
    }
    return {
        entry: { path: archivePath, type, expandedBytes, mode: mode & 0o777 },
        entryLength,
        expandedBytes,
    };
}

function readCentralDirectoryEntries(
    descriptor: number,
    directory: ZipCentralDirectory,
    limits: ArchiveLimits
): ArchiveEntry[] {
    const entries: ArchiveEntry[] = [];
    const centralEnd = directory.centralOffset + directory.centralBytes;
    let position = directory.centralOffset;
    let total = 0;
    for (let index = 0; index < directory.entryCount; index += 1) {
        const record = readCentralDirectoryEntry(descriptor, position, centralEnd, limits);
        total += record.expandedBytes;
        if (total > limits.expandedBytes) {
            throw archiveLimitError('aggregate expanded bytes exceed the limit');
        }
        entries.push(record.entry);
        position += record.entryLength;
    }
    if (position !== centralEnd) {
        throw new Error('central directory contains trailing metadata');
    }
    return entries.filter((entry) => entry.path.length > 0);
}

export function zipEntries(
    path: string,
    errors: string[],
    limits: ArchiveLimits = RELEASE_PROOF_ARCHIVE_LIMITS
): ArchiveEntry[] {
    let descriptor: number | undefined;
    try {
        const size = statSync(path).size;
        if (size > limits.candidateFileBytes) {
            errors.push('zip archive exceeds the candidate file-size limit');
            return [];
        }
        descriptor = openSync(path, 'r');
        const tailLength = Math.min(size, 65_557);
        const tail = readZipBuffer(descriptor, tailLength, size - tailLength);
        if (tail === undefined) {
            throw new Error('end of central directory is truncated');
        }
        const fields = zipDirectoryFields(tail);
        validateZipDirectoryFields(fields, size, limits);
        return readCentralDirectoryEntries(
            descriptor,
            {
                centralBytes: fields.centralBytes,
                centralOffset: fields.centralOffset,
                entryCount: fields.entryCount,
            },
            limits
        );
    } catch (error) {
        errors.push(
            error instanceof Error ? `zip archive is unreadable: ${error.message}` : 'zip archive is unreadable'
        );
        return [];
    } finally {
        if (descriptor !== undefined) {
            closeSync(descriptor);
        }
    }
}
