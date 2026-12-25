import { createCrc32, type IncrementalCrc32 } from './crc32';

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
const MAX_ENTRIES = 0xfffe;
const MAX_UINT32 = 0xffffffff;
const DEFAULT_MAX_CHUNK_BYTES = 512 * 1024;
const NESTED_ARCHIVE_EXTENSION = /\.(?:7z|bz2|dawproject|gz|oudep|rar|tar|tgz|xz|zip)$/i;
const TEXT_ENCODER = new TextEncoder();

export type StreamingZipByteSink = (chunk: Uint8Array<ArrayBuffer>) => void | Promise<void>;

export type StreamingStoreZipWriterOptions = {
    sink: StreamingZipByteSink;
    maxChunkBytes?: number;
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
    if (!Number.isInteger(value) || value < 0 || value > MAX_UINT32) {
        throw new Error(`${label} exceeds 32-bit ZIP limit: ${String(value)}`);
    }
}

export function createStreamingStoreZipWriter(options: StreamingStoreZipWriterOptions): StreamingStoreZipWriter {
    const { sink, checkContinue } = options;
    const maxChunkBytes = options.maxChunkBytes ?? DEFAULT_MAX_CHUNK_BYTES;
    if (!Number.isInteger(maxChunkBytes) || maxChunkBytes < 1 || maxChunkBytes > DEFAULT_MAX_CHUNK_BYTES) {
        throw new Error(`Invalid maxChunkBytes: ${String(maxChunkBytes)}`);
    }

    const records: CentralDirectoryRecord[] = [];
    const seenPaths = new Set<string>();
    let offset = 0;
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
            if (offset > MAX_UINT32) {
                throw new Error('ZIP archive exceeds 32-bit offset limit');
            }
            checkContinue?.();
        }
    }

    return {
        async beginEntry({ path, byteLength, crc32 }): Promise<void> {
            if (finished) {
                throw new Error('Streaming ZIP writer has already finished');
            }
            if (openEntry !== null) {
                throw new Error(`Cannot begin ZIP entry "${path}" before closing "${openEntry.path}"`);
            }
            if (records.length >= MAX_ENTRIES) {
                throw new Error(`ZIP entry count exceeds ${String(MAX_ENTRIES)}`);
            }
            const pathBytes = validateSafeArchivePath(path);
            if (seenPaths.has(path)) {
                throw new Error(`Duplicate ZIP entry path: ${path}`);
            }
            assertUint32(byteLength, `Entry "${path}" byteLength`);
            const normalizedCrc = crc32 >>> 0;
            const localHeaderOffset = offset;
            assertUint32(localHeaderOffset + LOCAL_HEADER_BYTES + pathBytes.byteLength + byteLength, `Archive offset`);

            const header = new Uint8Array(new ArrayBuffer(LOCAL_HEADER_BYTES + pathBytes.byteLength));
            const view = new DataView(header.buffer);
            view.setUint32(0, LOCAL_ENTRY_SIGNATURE, true);
            view.setUint16(4, ZIP_VERSION, true);
            view.setUint16(6, UTF8_FLAG, true);
            view.setUint16(8, STORE_METHOD, true);
            view.setUint16(10, 0, true);
            view.setUint16(12, 0, true);
            view.setUint32(14, normalizedCrc, true);
            view.setUint32(18, byteLength, true);
            view.setUint32(22, byteLength, true);
            view.setUint16(26, pathBytes.byteLength, true);
            view.setUint16(28, 0, true);
            header.set(pathBytes, LOCAL_HEADER_BYTES);

            seenPaths.add(path);
            openEntry = {
                path,
                pathBytes,
                declaredByteLength: byteLength,
                declaredCrc32: normalizedCrc,
                localHeaderOffset,
                written: 0,
                crc: createCrc32(),
            };
            await emitBounded(header);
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

        async endEntry(): Promise<void> {
            if (finished || openEntry === null) {
                throw new Error('No open ZIP entry to end');
            }
            const entry = openEntry;
            openEntry = null;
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
            records.push({
                pathBytes: entry.pathBytes,
                byteLength: entry.declaredByteLength,
                crc32: entry.declaredCrc32,
                localHeaderOffset: entry.localHeaderOffset,
            });
        },

        async finish(): Promise<void> {
            if (finished) {
                throw new Error('Streaming ZIP writer has already finished');
            }
            if (openEntry !== null) {
                throw new Error(`Cannot finish ZIP archive while entry "${openEntry.path}" is still open`);
            }
            const centralDirOffset = offset;
            assertUint32(centralDirOffset, 'ZIP central directory offset');

            let centralDirBytes = 0;
            for (const record of records) {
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
                centralDirBytes += header.byteLength;
                assertUint32(centralDirBytes, 'ZIP central directory size');
                await emitBounded(header);
            }

            const endRecord = new Uint8Array(new ArrayBuffer(END_RECORD_BYTES));
            const endView = new DataView(endRecord.buffer);
            endView.setUint32(0, END_SIGNATURE, true);
            endView.setUint16(4, 0, true);
            endView.setUint16(6, 0, true);
            endView.setUint16(8, records.length, true);
            endView.setUint16(10, records.length, true);
            endView.setUint32(12, centralDirBytes, true);
            endView.setUint32(16, centralDirOffset, true);
            endView.setUint16(20, 0, true);
            await emitBounded(endRecord);
            finished = true;
        },
    };
}
