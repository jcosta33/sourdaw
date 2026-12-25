import { createCrc32 } from './crc32';
import {
    DATA_DESCRIPTOR_FLAG,
    END_BYTES,
    findEndRecordOffset,
    hasPrefixNestedArchiveMagic,
    LOCAL_ENTRY_BYTES,
    LOCAL_ENTRY_SIGNATURE,
    MAX_ENTRIES,
    MAX_ENTRY_UNCOMPRESSED_BYTES,
    MAX_GUARDED_ZIP_BYTES,
    parseCentralDirectory,
    type RandomAccessZipEntry,
} from './randomAccessZipValidation';

export { MAX_GUARDED_ZIP_BYTES, type RandomAccessZipEntry } from './randomAccessZipValidation';

const MAX_EOCD_SEARCH_BYTES = 65_557;
const DEFAULT_STREAM_WINDOW_BYTES = 256 * 1024;

export type RandomAccessZipSource = {
    size: number;
    slice: (start: number, end: number) => Promise<Uint8Array<ArrayBuffer>>;
};

export type RandomAccessZipReader = {
    readonly size: number;
    readonly entries: ReadonlyMap<string, RandomAccessZipEntry>;
    readonly entryOrder: readonly string[];
    readEntryBytes: (
        path: string,
        options?: { maxBytes?: number; checkContinue?: () => void }
    ) => Promise<Uint8Array<ArrayBuffer>>;
    streamEntry: (
        path: string,
        onChunk: (chunk: Uint8Array<ArrayBuffer>) => void | Promise<void>,
        options?: { windowBytes?: number; checkContinue?: () => void }
    ) => Promise<void>;
};

export function blobToRandomAccessZipSource(blob: Blob): RandomAccessZipSource {
    return {
        size: blob.size,
        async slice(start: number, end: number): Promise<Uint8Array<ArrayBuffer>> {
            const buffer = await blob.slice(start, end).arrayBuffer();
            return new Uint8Array(buffer);
        },
    };
}

async function readExactRange(
    source: RandomAccessZipSource,
    start: number,
    end: number,
    checkContinue?: () => void
): Promise<Uint8Array<ArrayBuffer>> {
    checkContinue?.();
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > source.size) {
        throw new Error('ZIP range extends beyond the archive bounds');
    }
    const bytes = await source.slice(start, end);
    checkContinue?.();
    if (bytes.byteLength !== end - start) {
        throw new Error('ZIP source returned an unexpected slice length');
    }
    return bytes;
}

async function resolveValidatedEntryDataOffset(
    source: RandomAccessZipSource,
    entry: RandomAccessZipEntry,
    checkContinue?: () => void
): Promise<number> {
    const fixed = await readExactRange(
        source,
        entry.localHeaderOffset,
        entry.localHeaderOffset + LOCAL_ENTRY_BYTES,
        checkContinue
    );
    const view = new DataView(fixed.buffer, fixed.byteOffset, fixed.byteLength);
    if (view.getUint32(0, true) !== LOCAL_ENTRY_SIGNATURE) {
        throw new Error(`ZIP local entry signature is invalid: ${entry.path}`);
    }
    const localFlags = view.getUint16(6, true);
    const localCompression = view.getUint16(8, true);
    const localCrc = view.getUint32(14, true);
    const localCompressedSize = view.getUint32(18, true);
    const localUncompressedSize = view.getUint32(22, true);
    if (
        localFlags !== entry.flags ||
        localCompression !== entry.compression ||
        localCrc !== entry.crc32 ||
        localCompressedSize !== entry.compressedSize ||
        localUncompressedSize !== entry.uncompressedSize
    ) {
        throw new Error(`ZIP local and central entry metadata disagree: ${entry.path}`);
    }
    if ((localFlags & DATA_DESCRIPTOR_FLAG) !== 0) {
        throw new Error(`ZIP data-descriptor entries are not supported: ${entry.path}`);
    }
    const localNameLength = view.getUint16(26, true);
    const localExtraLength = view.getUint16(28, true);
    if (localNameLength !== entry.nameBytes.byteLength) {
        throw new Error(`ZIP local and central entry names disagree: ${entry.path}`);
    }
    const nameOffset = entry.localHeaderOffset + LOCAL_ENTRY_BYTES;
    const localName = await readExactRange(source, nameOffset, nameOffset + localNameLength, checkContinue);
    if (localName.some((byte, index) => byte !== entry.nameBytes[index])) {
        throw new Error(`ZIP local and central entry names disagree: ${entry.path}`);
    }
    const dataOffset = nameOffset + localNameLength + localExtraLength;
    if (dataOffset + entry.compressedSize > source.size) {
        throw new Error(`ZIP entry data extends beyond archive bounds: ${entry.path}`);
    }
    return dataOffset;
}

export async function readRandomAccessZip(
    source: RandomAccessZipSource,
    options: { checkContinue?: () => void } = {}
): Promise<RandomAccessZipReader> {
    if (!Number.isSafeInteger(source.size) || source.size < END_BYTES) {
        throw new Error('Input is not a supported ZIP archive');
    }
    if (source.size > MAX_GUARDED_ZIP_BYTES) {
        throw new Error(`ZIP archive byte limit exceeds ${String(MAX_GUARDED_ZIP_BYTES)}`);
    }
    const tailStart = Math.max(0, source.size - MAX_EOCD_SEARCH_BYTES);
    const tail = await readExactRange(source, tailStart, source.size, options.checkContinue);
    const eocdOffsetInTail = findEndRecordOffset(tail);
    const eocdOffset = tailStart + eocdOffsetInTail;
    const view = new DataView(tail.buffer, tail.byteOffset + eocdOffsetInTail, END_BYTES);

    const diskNumber = view.getUint16(4, true);
    const centralDisk = view.getUint16(6, true);
    const entriesOnDisk = view.getUint16(8, true);
    const totalEntries = view.getUint16(10, true);
    const centralSize = view.getUint32(12, true);
    const centralOffset = view.getUint32(16, true);
    if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== totalEntries) {
        throw new Error('ZIP entry counts or disk fields are inconsistent');
    }
    if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
        throw new Error('ZIP64 archives are not supported');
    }
    if (totalEntries > MAX_ENTRIES) {
        throw new Error(`ZIP entry count exceeds ${String(MAX_ENTRIES)}`);
    }
    if (centralOffset + centralSize !== eocdOffset) {
        throw new Error('ZIP central directory bounds are inconsistent');
    }

    const centralBytes = await readExactRange(
        source,
        centralOffset,
        centralOffset + centralSize,
        options.checkContinue
    );
    const { entries, entryOrder } = parseCentralDirectory(centralBytes, totalEntries, source.size);

    return {
        size: source.size,
        entries,
        entryOrder,

        async readEntryBytes(
            path: string,
            entryOptions: { maxBytes?: number; checkContinue?: () => void } = {}
        ): Promise<Uint8Array<ArrayBuffer>> {
            const entry = entries.get(path);
            if (!entry) {
                throw new Error(`ZIP entry not found: ${path}`);
            }
            const maxBytes = entryOptions.maxBytes ?? MAX_ENTRY_UNCOMPRESSED_BYTES;
            if (entry.uncompressedSize > maxBytes) {
                throw new Error(`ZIP entry "${path}" exceeds maxBytes limit (${String(maxBytes)})`);
            }
            const dataOffset = await resolveValidatedEntryDataOffset(source, entry, entryOptions.checkContinue);
            const data = await readExactRange(
                source,
                dataOffset,
                dataOffset + entry.compressedSize,
                entryOptions.checkContinue
            );
            const crc = createCrc32();
            crc.update(data);
            if (crc.digest() !== entry.crc32) {
                throw new Error(`ZIP entry CRC does not match its output: ${path}`);
            }
            if (hasPrefixNestedArchiveMagic(data)) {
                throw new Error(`Nested archive content is not allowed: ${path}`);
            }
            return data;
        },

        async streamEntry(
            path: string,
            onChunk: (chunk: Uint8Array<ArrayBuffer>) => void | Promise<void>,
            entryOptions: { windowBytes?: number; checkContinue?: () => void } = {}
        ): Promise<void> {
            const entry = entries.get(path);
            if (!entry) {
                throw new Error(`ZIP entry not found: ${path}`);
            }
            const windowBytes = entryOptions.windowBytes ?? DEFAULT_STREAM_WINDOW_BYTES;
            if (!Number.isInteger(windowBytes) || windowBytes < 1) {
                throw new Error(`Invalid stream windowBytes: ${String(windowBytes)}`);
            }
            const dataOffset = await resolveValidatedEntryDataOffset(source, entry, entryOptions.checkContinue);
            const crc = createCrc32();
            let magicProbe = new Uint8Array(0);
            let magicChecked = false;
            let bytesRead = 0;

            for (let cursor = 0; cursor < entry.compressedSize; cursor += windowBytes) {
                const end = Math.min(cursor + windowBytes, entry.compressedSize);
                const chunk = await readExactRange(
                    source,
                    dataOffset + cursor,
                    dataOffset + end,
                    entryOptions.checkContinue
                );
                if (!magicChecked) {
                    const needed = Math.min(262 - magicProbe.byteLength, chunk.byteLength);
                    if (needed > 0) {
                        const next = new Uint8Array(magicProbe.byteLength + needed);
                        next.set(magicProbe);
                        next.set(chunk.subarray(0, needed), magicProbe.byteLength);
                        magicProbe = next;
                    }
                    if (magicProbe.byteLength >= 262 || cursor + chunk.byteLength === entry.compressedSize) {
                        if (hasPrefixNestedArchiveMagic(magicProbe)) {
                            throw new Error(`Nested archive content is not allowed: ${path}`);
                        }
                        magicChecked = true;
                    }
                }
                crc.update(chunk);
                bytesRead += chunk.byteLength;
                await onChunk(chunk);
                entryOptions.checkContinue?.();
            }

            if (bytesRead !== entry.uncompressedSize) {
                throw new Error(`ZIP entry does not match its declared size: ${path}`);
            }
            if (crc.digest() !== entry.crc32) {
                throw new Error(`ZIP entry CRC does not match its output: ${path}`);
            }
        },
    };
}
