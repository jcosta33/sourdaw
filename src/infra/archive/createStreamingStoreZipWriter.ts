import { createCrc32, type IncrementalCrc32 } from './crc32';
import {
    MAX_ENTRIES,
    MAX_ENTRY_UNCOMPRESSED_BYTES,
    MAX_GUARDED_ZIP_BYTES,
} from './randomAccessZipValidation';
import {
    assertSafeZipInteger,
    buildZip64CentralExtra,
    buildZip64EndRecords,
    buildZip64LocalExtra,
    needsZip64Field16,
    needsZip64Field32,
    ZIP64_EOCD_FIXED_BYTES,
    ZIP64_LOCATOR_BYTES,
    ZIP64_SENTINEL_16,
    ZIP64_SENTINEL_32,
    ZIP64_VERSION,
} from './zip64';

const LOCAL_ENTRY_SIGNATURE = 0x04034b50;
const CENTRAL_ENTRY_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;
const ZIP_VERSION = 20;
const UTF8_FLAG = 0x0800;
const STORE_METHOD = 0;
const LOCAL_HEADER_BYTES = 30;
const CENTRAL_HEADER_BYTES = 46;
const END_RECORD_BYTES = 22;
const MAX_PATH_BYTES = 255;
const DEFAULT_MAX_CHUNK_BYTES = 512 * 1024;
const NESTED_ARCHIVE_EXTENSION = /\.(?:7z|bz2|dawproject|gz|oudep|rar|tar|tgz|xz|zip)$/i;
const TEXT_ENCODER = new TextEncoder();

export type StreamingZipByteSink = (chunk: Uint8Array<ArrayBuffer>) => void | Promise<void>;

export type StreamingStoreZipWriterOptions = {
    sink: StreamingZipByteSink;
    maxChunkBytes?: number;
    maxArchiveBytes?: number;
    maxEntryBytes?: number;
    checkContinue?: () => void;
};

type CentralDirectoryRecord = {
    pathBytes: Uint8Array<ArrayBuffer>;
    byteLength: number;
    crc32: number;
    localHeaderOffset: number;
};

type OpenEntryState = {
    path: string;
    pathBytes: Uint8Array<ArrayBuffer>;
    declaredByteLength: number;
    declaredCrc32: number;
    localHeaderOffset: number;
    written: number;
    crc: IncrementalCrc32;
};

export type StreamingStoreZipWriter = {
    beginEntry: (entry: { path: string; byteLength: number; crc32: number }) => Promise<void>;
    write: (chunk: Uint8Array) => Promise<void>;
    endEntry: () => Promise<void>;
    finish: () => Promise<void>;
};

function validateSafeArchivePath(path: string): Uint8Array<ArrayBuffer> {
    const encoded = TEXT_ENCODER.encode(path);
    const pathBytes = new Uint8Array(new ArrayBuffer(encoded.byteLength));
    pathBytes.set(encoded);
    if (pathBytes.byteLength === 0 || pathBytes.byteLength > MAX_PATH_BYTES) {
        throw new Error(`Unsafe archive path length: ${path}`);
    }
    if (path.includes('\\') || path.includes('\0') || path.startsWith('/') || /^[A-Za-z]:/.test(path)) {
        throw new Error(`Unsafe archive path: ${path}`);
    }
    if (path.endsWith('/')) {
        throw new Error(`Directory entries are not supported by streaming ZIP writer: ${path}`);
    }
    const parts = path.split('/');
    if (parts.length === 0 || parts.some((part) => part === '' || part === '.' || part === '..')) {
        throw new Error(`Unsafe archive path: ${path}`);
    }
    if (NESTED_ARCHIVE_EXTENSION.test(path)) {
        throw new Error(`Nested archive entries are not allowed: ${path}`);
    }
    return pathBytes;
}

function buildLocalHeader(
    pathBytes: Uint8Array<ArrayBuffer>,
    byteLength: number,
    crc32: number
): Uint8Array<ArrayBuffer> {
    const zip64Extra = buildZip64LocalExtra(byteLength);
    const useZip64 = zip64Extra.byteLength > 0;
    const header = new Uint8Array(
        new ArrayBuffer(LOCAL_HEADER_BYTES + pathBytes.byteLength + zip64Extra.byteLength)
    );
    const view = new DataView(header.buffer);
    view.setUint32(0, LOCAL_ENTRY_SIGNATURE, true);
    view.setUint16(4, useZip64 ? ZIP64_VERSION : ZIP_VERSION, true);
    view.setUint16(6, UTF8_FLAG, true);
    view.setUint16(8, STORE_METHOD, true);
    view.setUint16(10, 0, true);
    view.setUint16(12, 0, true);
    view.setUint32(14, crc32, true);
    view.setUint32(18, useZip64 ? ZIP64_SENTINEL_32 : byteLength, true);
    view.setUint32(22, useZip64 ? ZIP64_SENTINEL_32 : byteLength, true);
    view.setUint16(26, pathBytes.byteLength, true);
    view.setUint16(28, zip64Extra.byteLength, true);
    header.set(pathBytes, LOCAL_HEADER_BYTES);
    if (useZip64) {
        header.set(zip64Extra, LOCAL_HEADER_BYTES + pathBytes.byteLength);
    }
    return header;
}

function buildCentralHeader(record: CentralDirectoryRecord): Uint8Array<ArrayBuffer> {
    const zip64Extra = buildZip64CentralExtra(record.byteLength, record.localHeaderOffset);
    const useZip64 = zip64Extra.byteLength > 0;
    const needSize64 = needsZip64Field32(record.byteLength);
    const needOffset64 = needsZip64Field32(record.localHeaderOffset);
    const version = useZip64 ? ZIP64_VERSION : ZIP_VERSION;
    const header = new Uint8Array(
        new ArrayBuffer(CENTRAL_HEADER_BYTES + record.pathBytes.byteLength + zip64Extra.byteLength)
    );
    const view = new DataView(header.buffer);
    view.setUint32(0, CENTRAL_ENTRY_SIGNATURE, true);
    view.setUint16(4, version, true);
    view.setUint16(6, version, true);
    view.setUint16(8, UTF8_FLAG, true);
    view.setUint16(10, STORE_METHOD, true);
    view.setUint16(12, 0, true);
    view.setUint16(14, 0, true);
    view.setUint32(16, record.crc32, true);
    view.setUint32(20, needSize64 ? ZIP64_SENTINEL_32 : record.byteLength, true);
    view.setUint32(24, needSize64 ? ZIP64_SENTINEL_32 : record.byteLength, true);
    view.setUint16(28, record.pathBytes.byteLength, true);
    view.setUint16(30, zip64Extra.byteLength, true);
    view.setUint16(32, 0, true);
    view.setUint16(34, 0, true);
    view.setUint16(36, 0, true);
    view.setUint32(38, 0, true);
    view.setUint32(42, needOffset64 ? ZIP64_SENTINEL_32 : record.localHeaderOffset, true);
    header.set(record.pathBytes, CENTRAL_HEADER_BYTES);
    if (useZip64) {
        header.set(zip64Extra, CENTRAL_HEADER_BYTES + record.pathBytes.byteLength);
    }
    return header;
}

function buildEndRecord(
    entryCount: number,
    centralDirBytes: number,
    centralDirOffset: number
): Uint8Array<ArrayBuffer> {
    const endRecord = new Uint8Array(new ArrayBuffer(END_RECORD_BYTES));
    const endView = new DataView(endRecord.buffer);
    endView.setUint32(0, END_SIGNATURE, true);
    endView.setUint16(4, 0, true);
    endView.setUint16(6, 0, true);
    endView.setUint16(8, entryCount, true);
    endView.setUint16(10, entryCount, true);
    endView.setUint32(12, centralDirBytes, true);
    endView.setUint32(16, centralDirOffset, true);
    endView.setUint16(20, 0, true);
    return endRecord;
}

function createOpenEntry(input: {
    entry: { path: string; byteLength: number; crc32: number };
    recordCount: number;
    seenPaths: Set<string>;
    offset: number;
    totalUncompressedBytes: number;
    maxArchiveBytes: number;
    maxEntryBytes: number;
}): OpenEntryState {
    const { entry, recordCount, seenPaths, offset, totalUncompressedBytes, maxArchiveBytes, maxEntryBytes } = input;
    if (recordCount >= MAX_ENTRIES) {
        throw new Error(`ZIP entry count exceeds ${String(MAX_ENTRIES)}`);
    }
    const pathBytes = validateSafeArchivePath(entry.path);
    if (seenPaths.has(entry.path)) {
        throw new Error(`Duplicate ZIP entry path: ${entry.path}`);
    }
    assertSafeZipInteger(entry.byteLength, `Entry "${entry.path}" byteLength`);
    if (entry.byteLength > maxEntryBytes) {
        throw new Error(`ZIP entry exceeds uncompressed byte limit: ${entry.path}`);
    }
    if (
        !Number.isSafeInteger(totalUncompressedBytes + entry.byteLength) ||
        totalUncompressedBytes + entry.byteLength > maxArchiveBytes
    ) {
        throw new Error(`ZIP archive byte limit exceeds ${String(maxArchiveBytes)}`);
    }
    const normalizedCrc = entry.crc32 >>> 0;
    const localExtraBytes = needsZip64Field32(entry.byteLength) ? 20 : 0;
    const projectedEnd = offset + LOCAL_HEADER_BYTES + pathBytes.byteLength + localExtraBytes + entry.byteLength;
    assertSafeZipInteger(projectedEnd, 'Archive offset');
    if (projectedEnd > maxArchiveBytes) {
        throw new Error(`ZIP archive byte limit exceeds ${String(maxArchiveBytes)}`);
    }
    seenPaths.add(entry.path);
    return {
        path: entry.path,
        pathBytes,
        declaredByteLength: entry.byteLength,
        declaredCrc32: normalizedCrc,
        localHeaderOffset: offset,
        written: 0,
        crc: createCrc32(),
    };
}

function finalizeOpenEntry(entry: OpenEntryState): CentralDirectoryRecord {
    if (entry.written !== entry.declaredByteLength) {
        throw new Error(
            `ZIP entry "${entry.path}" wrote ${String(entry.written)} byte(s); expected ${String(entry.declaredByteLength)}`
        );
    }
    const actualCrc = entry.crc.digest();
    if (actualCrc !== entry.declaredCrc32) {
        throw new Error(
            `ZIP entry "${entry.path}" CRC-32 mismatch: expected ${entry.declaredCrc32.toString(16)}, got ${actualCrc.toString(16)}`
        );
    }
    return {
        pathBytes: entry.pathBytes,
        byteLength: entry.declaredByteLength,
        crc32: entry.declaredCrc32,
        localHeaderOffset: entry.localHeaderOffset,
    };
}

async function finishZipArchive(
    records: readonly CentralDirectoryRecord[],
    offset: number,
    maxArchiveBytes: number,
    emitBounded: (bytes: Uint8Array) => Promise<void>
): Promise<void> {
    assertSafeZipInteger(offset, 'ZIP central directory offset');
    const projectedCentralDirBytes = records.reduce(
        (sum, record) =>
            sum +
            CENTRAL_HEADER_BYTES +
            record.pathBytes.byteLength +
            buildZip64CentralExtra(record.byteLength, record.localHeaderOffset).byteLength,
        0
    );
    assertSafeZipInteger(projectedCentralDirBytes, 'ZIP central directory size');
    const needsZip64End =
        needsZip64Field32(offset) ||
        needsZip64Field32(projectedCentralDirBytes) ||
        needsZip64Field16(records.length);
    const zip64EndBytes = needsZip64End ? ZIP64_EOCD_FIXED_BYTES + ZIP64_LOCATOR_BYTES : 0;
    const projectedArchiveEnd = offset + projectedCentralDirBytes + zip64EndBytes + END_RECORD_BYTES;
    assertSafeZipInteger(projectedArchiveEnd, 'ZIP archive end offset');
    if (projectedArchiveEnd > maxArchiveBytes) {
        throw new Error(`ZIP archive byte limit exceeds ${String(maxArchiveBytes)}`);
    }
    let centralDirBytes = 0;
    for (const record of records) {
        const header = buildCentralHeader(record);
        centralDirBytes += header.byteLength;
        await emitBounded(header);
    }
    if (needsZip64End) {
        await emitBounded(buildZip64EndRecords(records.length, centralDirBytes, offset, offset + centralDirBytes));
    }
    await emitBounded(
        buildEndRecord(
            Math.min(records.length, ZIP64_SENTINEL_16),
            Math.min(centralDirBytes, ZIP64_SENTINEL_32),
            Math.min(offset, ZIP64_SENTINEL_32)
        )
    );
}

function resolveWriterLimits(options: StreamingStoreZipWriterOptions): {
    maxChunkBytes: number;
    maxArchiveBytes: number;
    maxEntryBytes: number;
} {
    const maxChunkBytes = options.maxChunkBytes ?? DEFAULT_MAX_CHUNK_BYTES;
    if (!Number.isInteger(maxChunkBytes) || maxChunkBytes < 1 || maxChunkBytes > DEFAULT_MAX_CHUNK_BYTES) {
        throw new Error(`Invalid maxChunkBytes: ${String(maxChunkBytes)}`);
    }
    const maxArchiveBytes = options.maxArchiveBytes ?? MAX_GUARDED_ZIP_BYTES;
    if (!Number.isSafeInteger(maxArchiveBytes) || maxArchiveBytes < 1) {
        throw new Error(`Invalid maxArchiveBytes: ${String(maxArchiveBytes)}`);
    }
    const maxEntryBytes = options.maxEntryBytes ?? MAX_ENTRY_UNCOMPRESSED_BYTES;
    if (!Number.isSafeInteger(maxEntryBytes) || maxEntryBytes < 1) {
        throw new Error(`Invalid maxEntryBytes: ${String(maxEntryBytes)}`);
    }
    return { maxChunkBytes, maxArchiveBytes, maxEntryBytes };
}

export function createStreamingStoreZipWriter(options: StreamingStoreZipWriterOptions): StreamingStoreZipWriter {
    const { sink, checkContinue } = options;
    const { maxChunkBytes, maxArchiveBytes, maxEntryBytes } = resolveWriterLimits(options);

    const records: CentralDirectoryRecord[] = [];
    const seenPaths = new Set<string>();
    let offset = 0;
    let totalUncompressedBytes = 0;
    let openEntry: OpenEntryState | null = null;
    let finished = false;

    async function emitBounded(bytes: Uint8Array): Promise<void> {
        for (let start = 0; start < bytes.byteLength; start += maxChunkBytes) {
            checkContinue?.();
            const end = Math.min(start + maxChunkBytes, bytes.byteLength);
            const slice = new Uint8Array(new ArrayBuffer(end - start));
            slice.set(bytes.subarray(start, end));
            await sink(slice);
            offset += slice.byteLength;
            if (!Number.isSafeInteger(offset) || offset > maxArchiveBytes) {
                throw new Error('ZIP archive exceeds maximum supported size');
            }
            checkContinue?.();
        }
    }

    return {
        async beginEntry(entry): Promise<void> {
            if (finished || openEntry !== null) {
                throw new Error(`Cannot begin ZIP entry "${entry.path}"`);
            }
            const nextEntry = createOpenEntry({
                entry,
                recordCount: records.length,
                seenPaths,
                offset,
                totalUncompressedBytes,
                maxArchiveBytes,
                maxEntryBytes,
            });
            openEntry = nextEntry;
            await emitBounded(
                buildLocalHeader(nextEntry.pathBytes, nextEntry.declaredByteLength, nextEntry.declaredCrc32)
            );
        },

        async write(chunk: Uint8Array): Promise<void> {
            if (finished || openEntry === null) {
                throw new Error('No open ZIP entry to write to');
            }
            if (chunk.byteLength === 0) {
                return;
            }
            if (openEntry.written + chunk.byteLength > openEntry.declaredByteLength) {
                throw new Error(`ZIP entry "${openEntry.path}" exceeded its declared byteLength`);
            }
            openEntry.crc.update(chunk);
            openEntry.written += chunk.byteLength;
            await emitBounded(chunk);
        },

        endEntry(): Promise<void> {
            if (finished || openEntry === null) {
                return Promise.reject(new Error('No open ZIP entry to end'));
            }
            const entry = openEntry;
            openEntry = null;
            try {
                records.push(finalizeOpenEntry(entry));
                totalUncompressedBytes += entry.declaredByteLength;
                return Promise.resolve();
            } catch (error) {
                return Promise.reject(error instanceof Error ? error : new Error(String(error)));
            }
        },

        async finish(): Promise<void> {
            if (finished || openEntry !== null) {
                throw new Error('Cannot finish ZIP archive in its current state');
            }
            await finishZipArchive(records, offset, maxArchiveBytes, emitBounded);
            finished = true;
        },
    };
}
