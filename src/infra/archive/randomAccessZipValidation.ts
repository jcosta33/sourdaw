import { strFromU8 } from 'fflate';

import { parseZip64ExtraField, ZIP64_SENTINEL_16, ZIP64_SENTINEL_32 } from './zip64';

export const MAX_GUARDED_ZIP_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_ENTRIES = 10_000;
export const MAX_ENTRY_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
export const END_BYTES = 22;
export const LOCAL_ENTRY_BYTES = 30;
export const END_SIGNATURE = 0x06054b50;
export const LOCAL_ENTRY_SIGNATURE = 0x04034b50;
export const DATA_DESCRIPTOR_FLAG = 0x0008;

const MAX_PATH_BYTES = 255;
const CENTRAL_ENTRY_SIGNATURE = 0x02014b50;
const CENTRAL_ENTRY_BYTES = 46;
const UNIX_CREATOR = 3;
const UNIX_FILE_TYPE_MASK = 0xf000;
const UNIX_SYMLINK_TYPE = 0xa000;
const STORE_METHOD = 0;
const UTF8_FLAG = 0x0800;
const ENCRYPTED_FLAG = 0x0001;
const NESTED_ARCHIVE_EXTENSION = /\.(?:7z|bz2|dawproject|gz|oudep|rar|tar|tgz|xz|zip)$/i;
const TEXT_ENCODER = new TextEncoder();

export type RandomAccessZipEntry = {
    path: string;
    nameBytes: Uint8Array;
    flags: number;
    compression: number;
    crc32: number;
    compressedSize: number;
    uncompressedSize: number;
    localHeaderOffset: number;
};

function validatePath(path: string): void {
    const pathBytes = TEXT_ENCODER.encode(path).byteLength;
    if (pathBytes === 0 || pathBytes > MAX_PATH_BYTES) {
        throw new Error(`Unsafe archive path length: ${path}`);
    }
    if (path.includes('\\') || path.includes('\0') || path.startsWith('/') || /^[A-Za-z]:/.test(path)) {
        throw new Error(`Unsafe archive path: ${path}`);
    }
    const parts = path.endsWith('/') ? path.slice(0, -1).split('/') : path.split('/');
    if (parts.length === 0 || parts.some((part) => part === '' || part === '.' || part === '..')) {
        throw new Error(`Unsafe archive path: ${path}`);
    }
}

function startsWith(data: Uint8Array, signature: readonly number[]): boolean {
    if (data.byteLength < signature.length) {
        return false;
    }
    return signature.every((byte, index) => data[index] === byte);
}

export function hasPrefixNestedArchiveMagic(data: Uint8Array): boolean {
    return (
        startsWith(data, [0x50, 0x4b, 0x03, 0x04]) ||
        startsWith(data, [0x50, 0x4b, 0x05, 0x06]) ||
        startsWith(data, [0x1f, 0x8b]) ||
        startsWith(data, [0x42, 0x5a, 0x68]) ||
        startsWith(data, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]) ||
        startsWith(data, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]) ||
        startsWith(data, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]) ||
        (data.byteLength >= 262 && startsWith(data.subarray(257), [0x75, 0x73, 0x74, 0x61, 0x72]))
    );
}

export function findEndRecordOffset(tail: Uint8Array): number {
    const first = tail.byteLength - END_BYTES;
    const last = Math.max(0, first - 65_535);
    const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
    for (let offset = first; offset >= last; offset -= 1) {
        if (view.getUint32(offset, true) !== END_SIGNATURE) {
            continue;
        }
        const commentBytes = view.getUint16(offset + 20, true);
        if (offset + END_BYTES + commentBytes === tail.byteLength) {
            return offset;
        }
    }
    throw new Error('Input is not a supported ZIP archive');
}

function parseEntryFlagsAndCompression(view: DataView, offset: number): { flags: number; compression: number } {
    const creator = view.getUint16(offset + 4, true) >>> 8;
    const unixMode = view.getUint32(offset + 38, true) >>> 16;
    if (creator === UNIX_CREATOR && (unixMode & UNIX_FILE_TYPE_MASK) === UNIX_SYMLINK_TYPE) {
        throw new Error('ZIP symbolic links are not allowed');
    }
    const flags = view.getUint16(offset + 8, true);
    if ((flags & ENCRYPTED_FLAG) !== 0) {
        throw new Error('ZIP encrypted entries are not allowed');
    }
    if ((flags & DATA_DESCRIPTOR_FLAG) !== 0) {
        throw new Error('ZIP data-descriptor entries are not supported');
    }
    const compression = view.getUint16(offset + 10, true);
    if (compression !== STORE_METHOD) {
        throw new Error(`Unsupported ZIP compression method: ${String(compression)}`);
    }
    return { flags, compression };
}

function resolveZip64CentralEntrySizes(input: {
    centralBytes: Uint8Array;
    offset: number;
    nameLength: number;
    extraLength: number;
    rawCompressedSize: number;
    rawUncompressedSize: number;
    rawDiskStart: number;
    rawLocalHeaderOffset: number;
}): { compressedSize: number; uncompressedSize: number; localHeaderOffset: number } {
    const {
        centralBytes,
        offset,
        nameLength,
        extraLength,
        rawCompressedSize,
        rawUncompressedSize,
        rawDiskStart,
        rawLocalHeaderOffset,
    } = input;
    const needsUncompressed = rawUncompressedSize === ZIP64_SENTINEL_32;
    const needsCompressed = rawCompressedSize === ZIP64_SENTINEL_32;
    const needsOffset = rawLocalHeaderOffset === ZIP64_SENTINEL_32;
    const needsDisk = rawDiskStart === ZIP64_SENTINEL_16;
    const extraStart = offset + CENTRAL_ENTRY_BYTES + nameLength;
    const extraBytes = centralBytes.subarray(extraStart, extraStart + extraLength);
    const zip64 = parseZip64ExtraField(extraBytes, {
        uncompressedSize: needsUncompressed,
        compressedSize: needsCompressed,
        localHeaderOffset: needsOffset,
        diskStart: needsDisk,
    });
    const diskStart = needsDisk ? (zip64.diskStart ?? 0) : rawDiskStart;
    if (diskStart !== 0) {
        throw new Error('Multi-disk ZIP entries are not supported');
    }
    const compressedSize = needsCompressed ? zip64.compressedSize : rawCompressedSize;
    const uncompressedSize = needsUncompressed ? zip64.uncompressedSize : rawUncompressedSize;
    const localHeaderOffset = needsOffset ? zip64.localHeaderOffset : rawLocalHeaderOffset;
    if (compressedSize === undefined || uncompressedSize === undefined || localHeaderOffset === undefined) {
        throw new Error('Missing ZIP64 extra field');
    }
    return { compressedSize, uncompressedSize, localHeaderOffset };
}

function resolveCentralEntrySizes(input: {
    centralBytes: Uint8Array;
    view: DataView;
    offset: number;
    nameLength: number;
    extraLength: number;
}): { compressedSize: number; uncompressedSize: number; localHeaderOffset: number } {
    const { centralBytes, view, offset, nameLength, extraLength } = input;
    const rawCompressedSize = view.getUint32(offset + 20, true);
    const rawUncompressedSize = view.getUint32(offset + 24, true);
    const rawDiskStart = view.getUint16(offset + 34, true);
    const rawLocalHeaderOffset = view.getUint32(offset + 42, true);
    const hasZip64Sentinel =
        rawUncompressedSize === ZIP64_SENTINEL_32 ||
        rawCompressedSize === ZIP64_SENTINEL_32 ||
        rawLocalHeaderOffset === ZIP64_SENTINEL_32 ||
        rawDiskStart === ZIP64_SENTINEL_16;
    if (!hasZip64Sentinel) {
        if (rawDiskStart !== 0) {
            throw new Error('Multi-disk ZIP entries are not supported');
        }
        return {
            compressedSize: rawCompressedSize,
            uncompressedSize: rawUncompressedSize,
            localHeaderOffset: rawLocalHeaderOffset,
        };
    }
    return resolveZip64CentralEntrySizes({
        centralBytes,
        offset,
        nameLength,
        extraLength,
        rawCompressedSize,
        rawUncompressedSize,
        rawDiskStart,
        rawLocalHeaderOffset,
    });
}

function parseSingleCentralDirectoryEntry(input: {
    centralBytes: Uint8Array;
    view: DataView;
    offset: number;
    centralOffset: number;
    maxEntryBytes: number;
}): { entry: RandomAccessZipEntry; nextOffset: number } {
    const { centralBytes, view, offset, centralOffset, maxEntryBytes } = input;
    if (offset + CENTRAL_ENTRY_BYTES > centralBytes.byteLength) {
        throw new Error('ZIP central directory entry extends beyond bounds');
    }
    if (view.getUint32(offset, true) !== CENTRAL_ENTRY_SIGNATURE) {
        throw new Error('ZIP central directory entry signature is invalid');
    }
    const { flags, compression } = parseEntryFlagsAndCompression(view, offset);
    const crc32 = view.getUint32(offset + 16, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const recordBytes = CENTRAL_ENTRY_BYTES + nameLength + extraLength + commentLength;
    if (offset + recordBytes > centralBytes.byteLength) {
        throw new Error('ZIP central directory entry extends beyond bounds');
    }
    const { compressedSize, uncompressedSize, localHeaderOffset } = resolveCentralEntrySizes({
        centralBytes,
        view,
        offset,
        nameLength,
        extraLength,
    });
    if (compressedSize !== uncompressedSize) {
        throw new Error('ZIP STORE entry compressed and uncompressed sizes disagree');
    }
    const nameBytes = centralBytes.slice(offset + CENTRAL_ENTRY_BYTES, offset + CENTRAL_ENTRY_BYTES + nameLength);
    const path = strFromU8(nameBytes, (flags & UTF8_FLAG) === 0);
    validatePath(path);
    if (!path.endsWith('/') && NESTED_ARCHIVE_EXTENSION.test(path)) {
        throw new Error(`Nested archive entries are not allowed: ${path}`);
    }
    if (uncompressedSize > maxEntryBytes) {
        throw new Error(`ZIP entry exceeds uncompressed byte limit: ${path}`);
    }
    if (localHeaderOffset >= centralOffset || localHeaderOffset + LOCAL_ENTRY_BYTES > centralOffset) {
        throw new Error(`ZIP local header extends beyond central directory offset: ${path}`);
    }
    return {
        entry: { path, nameBytes, flags, compression, crc32, compressedSize, uncompressedSize, localHeaderOffset },
        nextOffset: offset + recordBytes,
    };
}

function buildNonOverlappingBounds(
    entries: ReadonlyMap<string, RandomAccessZipEntry>,
    centralOffset: number
): Map<string, number> {
    const sorted = [...entries.values()].sort((a, b) => a.localHeaderOffset - b.localHeaderOffset);
    const maxDataEndByPath = new Map<string, number>();
    for (let index = 0; index < sorted.length; index += 1) {
        const current = sorted[index];
        if (!current) {
            continue;
        }
        const nextLimit = sorted[index + 1]?.localHeaderOffset ?? centralOffset;
        const minEnd =
            current.localHeaderOffset + LOCAL_ENTRY_BYTES + current.nameBytes.byteLength + current.compressedSize;
        if (!Number.isSafeInteger(minEnd) || minEnd > nextLimit) {
            throw new Error(`ZIP entry ranges overlap or exceed central directory offset: ${current.path}`);
        }
        maxDataEndByPath.set(current.path, nextLimit);
    }
    return maxDataEndByPath;
}

function resolveCentralDirectoryLimits(options: { maxArchiveBytes?: number; maxEntryBytes?: number }): {
    maxArchiveBytes: number;
    maxEntryBytes: number;
} {
    const maxArchiveBytes = options.maxArchiveBytes ?? MAX_GUARDED_ZIP_BYTES;
    const maxEntryBytes = options.maxEntryBytes ?? MAX_ENTRY_UNCOMPRESSED_BYTES;
    if (!Number.isSafeInteger(maxArchiveBytes) || maxArchiveBytes < 1) {
        throw new Error(`Invalid maxArchiveBytes: ${String(maxArchiveBytes)}`);
    }
    if (!Number.isSafeInteger(maxEntryBytes) || maxEntryBytes < 1) {
        throw new Error(`Invalid maxEntryBytes: ${String(maxEntryBytes)}`);
    }
    return { maxArchiveBytes, maxEntryBytes };
}

export function parseCentralDirectory(
    centralBytes: Uint8Array,
    entryCount: number,
    centralOffset: number,
    options: { maxArchiveBytes?: number; maxEntryBytes?: number } = {}
): { entries: Map<string, RandomAccessZipEntry>; entryOrder: string[]; maxDataEndByPath: Map<string, number> } {
    const { maxArchiveBytes, maxEntryBytes } = resolveCentralDirectoryLimits(options);

    const view = new DataView(centralBytes.buffer, centralBytes.byteOffset, centralBytes.byteLength);
    const entries = new Map<string, RandomAccessZipEntry>();
    const entryOrder: string[] = [];
    let offset = 0;
    let totalUncompressed = 0;

    for (let index = 0; index < entryCount; index += 1) {
        const { entry, nextOffset } = parseSingleCentralDirectoryEntry({
            centralBytes,
            view,
            offset,
            centralOffset,
            maxEntryBytes,
        });
        if (entries.has(entry.path)) {
            throw new Error(`Duplicate ZIP entry path: ${entry.path}`);
        }
        totalUncompressed += entry.uncompressedSize;
        if (!Number.isSafeInteger(totalUncompressed) || totalUncompressed > maxArchiveBytes) {
            throw new Error('ZIP total uncompressed bytes exceed the archive limit');
        }
        entries.set(entry.path, entry);
        entryOrder.push(entry.path);
        offset = nextOffset;
    }

    if (offset !== centralBytes.byteLength) {
        throw new Error('ZIP central directory entry count is inconsistent');
    }

    const maxDataEndByPath = buildNonOverlappingBounds(entries, centralOffset);
    return { entries, entryOrder, maxDataEndByPath };
}

export type StandardEocdFields = {
    eocdOffset: number;
    diskNumber: number;
    centralDisk: number;
    entriesOnDisk: number;
    totalEntries: number;
    centralSize: number;
    centralOffset: number;
    hasZip64Sentinel: boolean;
};

export function readStandardEocdFields(tail: Uint8Array, tailStart: number): StandardEocdFields {
    const eocdOffsetInTail = findEndRecordOffset(tail);
    const eocdOffset = tailStart + eocdOffsetInTail;
    const view = new DataView(tail.buffer, tail.byteOffset + eocdOffsetInTail, END_BYTES);
    const diskNumber = view.getUint16(4, true);
    const centralDisk = view.getUint16(6, true);
    const entriesOnDisk = view.getUint16(8, true);
    const totalEntries = view.getUint16(10, true);
    const centralSize = view.getUint32(12, true);
    const centralOffset = view.getUint32(16, true);
    const hasZip64Sentinel =
        [diskNumber, centralDisk, entriesOnDisk, totalEntries].includes(ZIP64_SENTINEL_16) ||
        centralSize === ZIP64_SENTINEL_32 ||
        centralOffset === ZIP64_SENTINEL_32;
    return {
        eocdOffset,
        diskNumber,
        centralDisk,
        entriesOnDisk,
        totalEntries,
        centralSize,
        centralOffset,
        hasZip64Sentinel,
    };
}

function matchesZip64Field(raw: number, sentinel: number, resolved: number): boolean {
    return raw === sentinel || raw === resolved;
}

export function assertZip64MatchesStandardEocd(
    eocd: StandardEocdFields,
    zip64: { totalEntries: number; centralSize: number; centralOffset: number }
): void {
    const diskOk =
        matchesZip64Field(eocd.diskNumber, ZIP64_SENTINEL_16, 0) &&
        matchesZip64Field(eocd.centralDisk, ZIP64_SENTINEL_16, 0);
    const countOk =
        matchesZip64Field(eocd.entriesOnDisk, ZIP64_SENTINEL_16, zip64.totalEntries) &&
        matchesZip64Field(eocd.totalEntries, ZIP64_SENTINEL_16, zip64.totalEntries);
    if (!diskOk || !countOk) {
        throw new Error('ZIP entry counts or disk fields are inconsistent');
    }
    const sizeOk = matchesZip64Field(eocd.centralSize, ZIP64_SENTINEL_32, zip64.centralSize);
    const offsetOk = matchesZip64Field(eocd.centralOffset, ZIP64_SENTINEL_32, zip64.centralOffset);
    if (!sizeOk || !offsetOk) {
        throw new Error('ZIP central directory bounds are inconsistent');
    }
}

export function validateStandardEndRecord(
    eocd: StandardEocdFields,
    maxCentralDirectoryBytes: number
): { totalEntries: number; centralSize: number; centralOffset: number } {
    if (eocd.diskNumber !== 0 || eocd.centralDisk !== 0 || eocd.entriesOnDisk !== eocd.totalEntries) {
        throw new Error('ZIP entry counts or disk fields are inconsistent');
    }
    if (eocd.totalEntries > MAX_ENTRIES) {
        throw new Error(`ZIP entry count exceeds ${String(MAX_ENTRIES)}`);
    }
    if (eocd.centralSize > maxCentralDirectoryBytes) {
        throw new Error(`ZIP central directory exceeds maximum size (${String(maxCentralDirectoryBytes)} bytes)`);
    }
    if (eocd.centralOffset + eocd.centralSize !== eocd.eocdOffset) {
        throw new Error('ZIP central directory bounds are inconsistent');
    }
    return { totalEntries: eocd.totalEntries, centralSize: eocd.centralSize, centralOffset: eocd.centralOffset };
}
