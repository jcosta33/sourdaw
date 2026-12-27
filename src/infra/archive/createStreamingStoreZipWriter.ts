import { createCrc32, type IncrementalCrc32 } from './crc32';
import {
    MAX_ENTRIES,
    MAX_ENTRY_UNCOMPRESSED_BYTES,
    MAX_GUARDED_ZIP_BYTES,
    MAX_ZIP32_OFFSET,
} from './randomAccessZipValidation';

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

function assertUint32(value: number, label: string): void {
    if (!Number.isInteger(value) || value < 0 || value > MAX_ZIP32_OFFSET) {
        throw new Error(`${label} exceeds 32-bit ZIP limit: ${String(value)}`);
    }
}

function buildLocalHeader(
    pathBytes: Uint8Array<ArrayBuffer>,
    byteLength: number,
    crc32: number
): Uint8Array<ArrayBuffer> {
    const header = new Uint8Array(new ArrayBuffer(LOCAL_HEADER_BYTES + pathBytes.byteLength));
    const view = new DataView(header.buffer);
    view.setUint32(0, LOCAL_ENTRY_SIGNATURE, true);
    view.setUint16(4, ZIP_VERSION, true);
    view.setUint16(6, UTF8_FLAG, true);
    view.setUint16(8, STORE_METHOD, true);
    view.setUint16(10, 0, true);
    view.setUint16(12, 0, true);
    view.setUint32(14, crc32, true);
    view.setUint32(18, byteLength, true);
    view.setUint32(22, byteLength, true);
    view.setUint16(26, pathBytes.byteLength, true);
    view.setUint16(28, 0, true);
    header.set(pathBytes, LOCAL_HEADER_BYTES);
    return header;
}

function buildCentralHeader(record: CentralDirectoryRecord): Uint8Array<ArrayBuffer> {
    const header = new Uint8Array(new ArrayBuffer(CENTRAL_HEADER_BYTES + record.pathBytes.byteLength));
    const view = new DataView(header.buffer);
    view.setUint32(0, CENTRAL_ENTRY_SIGNATURE, true);
    view.setUint16(4, ZIP_VERSION, true);
    view.setUint16(6, ZIP_VERSION, true);
    view.setUint16(8, UTF8_FLAG, true);
    view.setUint16(10, STORE_METHOD, true);
    view.setUint16(12, 0, true);
    view.setUint16(14, 0, true);
    view.setUint32(16, record.crc32, true);
    view.setUint32(20, record.byteLength, true);
    view.setUint32(24, record.byteLength, true);
    view.setUint16(28, record.pathBytes.byteLength, true);
    view.setUint16(30, 0, true);
    view.setUint16(32, 0, true);
    view.setUint16(34, 0, true);
    view.setUint16(36, 0, true);
    view.setUint32(38, 0, true);
    view.setUint32(42, record.localHeaderOffset, true);
    header.set(record.pathBytes, CENTRAL_HEADER_BYTES);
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
}): OpenEntryState {
    const { entry, recordCount, seenPaths, offset, totalUncompressedBytes, maxArchiveBytes } = input;
    if (recordCount >= MAX_ENTRIES) {
        throw new Error(`ZIP entry count exceeds ${String(MAX_ENTRIES)}`);
    }
    const pathBytes = validateSafeArchivePath(entry.path);
    if (seenPaths.has(entry.path)) {
        throw new Error(`Duplicate ZIP entry path: ${entry.path}`);
    }
    assertUint32(entry.byteLength, `Entry "${entry.path}" byteLength`);
    if (entry.byteLength > MAX_ENTRY_UNCOMPRESSED_BYTES) {
        throw new Error(`ZIP entry exceeds uncompressed byte limit: ${entry.path}`);
    }
    if (totalUncompressedBytes + entry.byteLength > maxArchiveBytes) {
        throw new Error(`ZIP archive byte limit exceeds ${String(maxArchiveBytes)}`);
    }
    const normalizedCrc = entry.crc32 >>> 0;
    const projectedEnd = offset + LOCAL_HEADER_BYTES + pathBytes.byteLength + entry.byteLength;
    assertUint32(projectedEnd, 'Archive offset');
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
    assertUint32(offset, 'ZIP central directory offset');
    const projectedCentralDirBytes = records.reduce(
        (sum, record) => sum + CENTRAL_HEADER_BYTES + record.pathBytes.byteLength,
        0
    );
    assertUint32(projectedCentralDirBytes, 'ZIP central directory size');
    assertUint32(offset + projectedCentralDirBytes + END_RECORD_BYTES, 'ZIP archive end offset');
    if (offset + projectedCentralDirBytes + END_RECORD_BYTES > maxArchiveBytes) {
        throw new Error(`ZIP archive byte limit exceeds ${String(maxArchiveBytes)}`);
    }
    let centralDirBytes = 0;
    for (const record of records) {
        const header = buildCentralHeader(record);
        centralDirBytes += header.byteLength;
        await emitBounded(header);
    }
    await emitBounded(buildEndRecord(records.length, centralDirBytes, offset));
}

function resolveWriterLimits(options: StreamingStoreZipWriterOptions): {
    maxChunkBytes: number;
    maxArchiveBytes: number;
} {
    const maxChunkBytes = options.maxChunkBytes ?? DEFAULT_MAX_CHUNK_BYTES;
    if (!Number.isInteger(maxChunkBytes) || maxChunkBytes < 1 || maxChunkBytes > DEFAULT_MAX_CHUNK_BYTES) {
        throw new Error(`Invalid maxChunkBytes: ${String(maxChunkBytes)}`);
    }
    const maxArchiveBytes = options.maxArchiveBytes ?? MAX_GUARDED_ZIP_BYTES;
    if (!Number.isInteger(maxArchiveBytes) || maxArchiveBytes < 1 || maxArchiveBytes > MAX_GUARDED_ZIP_BYTES) {
        throw new Error(`Invalid maxArchiveBytes: ${String(maxArchiveBytes)}`);
    }
    return { maxChunkBytes, maxArchiveBytes };
}

export function createStreamingStoreZipWriter(options: StreamingStoreZipWriterOptions): StreamingStoreZipWriter {
    const { sink, checkContinue } = options;
    const { maxChunkBytes, maxArchiveBytes } = resolveWriterLimits(options);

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
            if (offset > MAX_ZIP32_OFFSET || offset > maxArchiveBytes) {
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
