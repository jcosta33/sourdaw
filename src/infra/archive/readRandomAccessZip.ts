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
import {
    MAX_CENTRAL_DIRECTORY_BYTES,
    parseZip64EndRecord,
    parseZip64ExtraField,
    parseZip64Locator,
    ZIP64_EOCD_FIXED_BYTES,
    ZIP64_LOCATOR_BYTES,
    ZIP64_LOCATOR_SIGNATURE,
    ZIP64_SENTINEL_16,
    ZIP64_SENTINEL_32,
} from './zip64';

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

async function verifyLocalHeaderZip64Sizes(input: {
    source: RandomAccessZipSource;
    entry: RandomAccessZipEntry;
    nameOffset: number;
    localNameLength: number;
    localExtraLength: number;
    localCompressedSize: number;
    localUncompressedSize: number;
    maxDataEnd: number;
    checkContinue?: () => void;
}): Promise<void> {
    const {
        source,
        entry,
        nameOffset,
        localNameLength,
        localExtraLength,
        localCompressedSize,
        localUncompressedSize,
        maxDataEnd,
        checkContinue,
    } = input;
    const needsUncompressed = localUncompressedSize === ZIP64_SENTINEL_32;
    const needsCompressed = localCompressedSize === ZIP64_SENTINEL_32;
    const extraStart = nameOffset + localNameLength;
    const extraEnd = extraStart + localExtraLength;
    if (!Number.isSafeInteger(extraEnd) || extraEnd > maxDataEnd) {
        throw new Error(`ZIP entry data overlaps another entry or central directory: ${entry.path}`);
    }
    const localExtra = await readExactRange(source, extraStart, extraEnd, checkContinue);
    const zip64 = parseZip64ExtraField(localExtra, {
        uncompressedSize: needsUncompressed,
        compressedSize: needsCompressed,
        localHeaderOffset: false,
        diskStart: false,
    });
    const resolvedCompressed = needsCompressed ? zip64.compressedSize : localCompressedSize;
    const resolvedUncompressed = needsUncompressed ? zip64.uncompressedSize : localUncompressedSize;
    if (resolvedCompressed !== entry.compressedSize || resolvedUncompressed !== entry.uncompressedSize) {
        throw new Error(`ZIP local and central entry metadata disagree: ${entry.path}`);
    }
}

async function assertLocalHeaderMatchesCentral(input: {
    source: RandomAccessZipSource;
    view: DataView;
    entry: RandomAccessZipEntry;
    nameOffset: number;
    localNameLength: number;
    localExtraLength: number;
    maxDataEnd: number;
    checkContinue?: () => void;
}): Promise<void> {
    const { source, view, entry, nameOffset, localNameLength, localExtraLength, maxDataEnd, checkContinue } = input;
    if (view.getUint32(0, true) !== LOCAL_ENTRY_SIGNATURE) {
        throw new Error(`ZIP local entry signature is invalid: ${entry.path}`);
    }
    const localFlags = view.getUint16(6, true);
    const localCompression = view.getUint16(8, true);
    const localCrc = view.getUint32(14, true);
    if (localFlags !== entry.flags || localCompression !== entry.compression || localCrc !== entry.crc32) {
        throw new Error(`ZIP local and central entry metadata disagree: ${entry.path}`);
    }
    if ((localFlags & DATA_DESCRIPTOR_FLAG) !== 0) {
        throw new Error(`ZIP data-descriptor entries are not supported: ${entry.path}`);
    }

    const localCompressedSize = view.getUint32(18, true);
    const localUncompressedSize = view.getUint32(22, true);
    if (localCompressedSize !== ZIP64_SENTINEL_32 && localUncompressedSize !== ZIP64_SENTINEL_32) {
        if (localCompressedSize !== entry.compressedSize || localUncompressedSize !== entry.uncompressedSize) {
            throw new Error(`ZIP local and central entry metadata disagree: ${entry.path}`);
        }
        return;
    }

    await verifyLocalHeaderZip64Sizes({
        source,
        entry,
        nameOffset,
        localNameLength,
        localExtraLength,
        localCompressedSize,
        localUncompressedSize,
        maxDataEnd,
        checkContinue,
    });
}

async function resolveValidatedEntryDataOffset(input: {
    source: RandomAccessZipSource;
    entry: RandomAccessZipEntry;
    maxDataEnd: number;
    checkContinue?: () => void;
}): Promise<number> {
    const { source, entry, maxDataEnd, checkContinue } = input;
    if (entry.localHeaderOffset >= maxDataEnd || entry.localHeaderOffset + LOCAL_ENTRY_BYTES > maxDataEnd) {
        throw new Error(`ZIP local header extends beyond entry boundary: ${entry.path}`);
    }
    const fixed = await readExactRange(
        source,
        entry.localHeaderOffset,
        entry.localHeaderOffset + LOCAL_ENTRY_BYTES,
        checkContinue
    );
    const view = new DataView(fixed.buffer, fixed.byteOffset, fixed.byteLength);
    const localNameLength = view.getUint16(26, true);
    const localExtraLength = view.getUint16(28, true);
    if (localNameLength !== entry.nameBytes.byteLength) {
        throw new Error(`ZIP local and central entry names disagree: ${entry.path}`);
    }
    const nameOffset = entry.localHeaderOffset + LOCAL_ENTRY_BYTES;
    await assertLocalHeaderMatchesCentral({
        source,
        view,
        entry,
        nameOffset,
        localNameLength,
        localExtraLength,
        maxDataEnd,
        checkContinue,
    });
    const localName = await readExactRange(source, nameOffset, nameOffset + localNameLength, checkContinue);
    if (localName.some((byte, index) => byte !== entry.nameBytes[index])) {
        throw new Error(`ZIP local and central entry names disagree: ${entry.path}`);
    }
    const dataOffset = nameOffset + localNameLength + localExtraLength;
    if (!Number.isSafeInteger(dataOffset + entry.compressedSize) || dataOffset + entry.compressedSize > maxDataEnd) {
        throw new Error(`ZIP entry data overlaps another entry or central directory: ${entry.path}`);
    }
    return dataOffset;
}

type ReadZipEntryBytesInput = {
    source: RandomAccessZipSource;
    entries: ReadonlyMap<string, RandomAccessZipEntry>;
    maxDataEndByPath: ReadonlyMap<string, number>;
    centralOffset: number;
    defaultMaxEntryBytes: number;
    path: string;
    entryOptions?: { maxBytes?: number; checkContinue?: () => void };
};

async function readZipEntryBytes({
    source,
    entries,
    maxDataEndByPath,
    centralOffset,
    defaultMaxEntryBytes,
    path,
    entryOptions = {},
}: ReadZipEntryBytesInput): Promise<Uint8Array<ArrayBuffer>> {
    const entry = entries.get(path);
    if (!entry) {
        throw new Error(`ZIP entry not found: ${path}`);
    }
    const maxBytes = entryOptions.maxBytes ?? defaultMaxEntryBytes;
    if (entry.uncompressedSize > maxBytes) {
        throw new Error(`ZIP entry "${path}" exceeds maxBytes limit (${String(maxBytes)})`);
    }
    const dataOffset = await resolveValidatedEntryDataOffset({
        source,
        entry,
        maxDataEnd: maxDataEndByPath.get(path) ?? centralOffset,
        checkContinue: entryOptions.checkContinue,
    });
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
}

function checkStreamingMagic(
    magicProbe: Uint8Array<ArrayBuffer>,
    chunk: Uint8Array,
    isFinalChunk: boolean,
    path: string
): { nextProbe: Uint8Array<ArrayBuffer>; magicChecked: boolean } {
    const needed = Math.min(262 - magicProbe.byteLength, chunk.byteLength);
    let nextProbe = magicProbe;
    if (needed > 0) {
        nextProbe = new Uint8Array(new ArrayBuffer(magicProbe.byteLength + needed));
        nextProbe.set(magicProbe);
        nextProbe.set(chunk.subarray(0, needed), magicProbe.byteLength);
    }
    if (nextProbe.byteLength >= 262 || isFinalChunk) {
        if (hasPrefixNestedArchiveMagic(nextProbe)) {
            throw new Error(`Nested archive content is not allowed: ${path}`);
        }
        return { nextProbe, magicChecked: true };
    }
    return { nextProbe, magicChecked: false };
}

type StreamZipEntryInput = {
    source: RandomAccessZipSource;
    entries: ReadonlyMap<string, RandomAccessZipEntry>;
    maxDataEndByPath: ReadonlyMap<string, number>;
    centralOffset: number;
    path: string;
    onChunk: (chunk: Uint8Array<ArrayBuffer>) => void | Promise<void>;
    entryOptions?: { windowBytes?: number; checkContinue?: () => void };
};

async function streamZipEntry({
    source,
    entries,
    maxDataEndByPath,
    centralOffset,
    path,
    onChunk,
    entryOptions = {},
}: StreamZipEntryInput): Promise<void> {
    const entry = entries.get(path);
    if (!entry) {
        throw new Error(`ZIP entry not found: ${path}`);
    }
    const windowBytes = entryOptions.windowBytes ?? DEFAULT_STREAM_WINDOW_BYTES;
    if (!Number.isInteger(windowBytes) || windowBytes < 1) {
        throw new Error(`Invalid stream windowBytes: ${String(windowBytes)}`);
    }
    const dataOffset = await resolveValidatedEntryDataOffset({
        source,
        entry,
        maxDataEnd: maxDataEndByPath.get(path) ?? centralOffset,
        checkContinue: entryOptions.checkContinue,
    });
    const crc = createCrc32();
    let magicProbe = new Uint8Array(new ArrayBuffer(0));
    let magicChecked = false;
    let bytesRead = 0;

    for (let cursor = 0; cursor < entry.compressedSize; cursor += windowBytes) {
        const end = Math.min(cursor + windowBytes, entry.compressedSize);
        const chunk = await readExactRange(source, dataOffset + cursor, dataOffset + end, entryOptions.checkContinue);
        if (!magicChecked) {
            const check = checkStreamingMagic(
                magicProbe,
                chunk,
                cursor + chunk.byteLength === entry.compressedSize,
                path
            );
            magicProbe = check.nextProbe;
            magicChecked = check.magicChecked;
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
}

async function readTailOrRange(input: {
    source: RandomAccessZipSource;
    tail: Uint8Array;
    tailStart: number;
    start: number;
    end: number;
    checkContinue?: () => void;
}): Promise<Uint8Array> {
    const { source, tail, tailStart, start, end, checkContinue } = input;
    if (start >= tailStart && end <= tailStart + tail.byteLength) {
        return tail.subarray(start - tailStart, end - tailStart);
    }
    return readExactRange(source, start, end, checkContinue);
}

type StandardEocdFields = {
    eocdOffset: number;
    diskNumber: number;
    centralDisk: number;
    entriesOnDisk: number;
    totalEntries: number;
    centralSize: number;
    centralOffset: number;
    hasZip64Sentinel: boolean;
};

function readStandardEocdFields(tail: Uint8Array, tailStart: number): StandardEocdFields {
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

function assertZip64MatchesStandardEocd(
    eocd: StandardEocdFields,
    zip64: { totalEntries: number; centralSize: number; centralOffset: number }
): void {
    const diskBad =
        (eocd.diskNumber !== ZIP64_SENTINEL_16 && eocd.diskNumber !== 0) ||
        (eocd.centralDisk !== ZIP64_SENTINEL_16 && eocd.centralDisk !== 0);
    const countBad =
        (eocd.entriesOnDisk !== ZIP64_SENTINEL_16 && eocd.entriesOnDisk !== zip64.totalEntries) ||
        (eocd.totalEntries !== ZIP64_SENTINEL_16 && eocd.totalEntries !== zip64.totalEntries);
    if (diskBad || countBad) {
        throw new Error('ZIP entry counts or disk fields are inconsistent');
    }
    const sizeBad = eocd.centralSize !== ZIP64_SENTINEL_32 && eocd.centralSize !== zip64.centralSize;
    const offsetBad = eocd.centralOffset !== ZIP64_SENTINEL_32 && eocd.centralOffset !== zip64.centralOffset;
    if (sizeBad || offsetBad) {
        throw new Error('ZIP central directory bounds are inconsistent');
    }
}

async function resolveZip64EndRecord(input: {
    source: RandomAccessZipSource;
    tail: Uint8Array;
    tailStart: number;
    locatorBytes: Uint8Array;
    locatorOffset: number;
    eocd: StandardEocdFields;
    maxCentralDirectoryBytes: number;
    checkContinue?: () => void;
}): Promise<{ totalEntries: number; centralSize: number; centralOffset: number }> {
    const { source, tail, tailStart, locatorBytes, locatorOffset, eocd, maxCentralDirectoryBytes, checkContinue } = input;
    const { zip64EocdOffset } = parseZip64Locator(locatorBytes);
    if (zip64EocdOffset > locatorOffset - ZIP64_EOCD_FIXED_BYTES) {
        throw new Error('ZIP64 end-of-central-directory offset is out of bounds');
    }
    const zip64EocdBytes = await readTailOrRange({
        source,
        tail,
        tailStart,
        start: zip64EocdOffset,
        end: zip64EocdOffset + ZIP64_EOCD_FIXED_BYTES,
        checkContinue,
    });
    const zip64 = parseZip64EndRecord(zip64EocdBytes);
    const zip64EocdEnd = zip64EocdOffset + 12 + zip64.recordSize;
    if (!Number.isSafeInteger(zip64EocdEnd) || zip64EocdEnd !== locatorOffset) {
        throw new Error('ZIP64 end-of-central-directory bounds are inconsistent');
    }
    if (
        !Number.isSafeInteger(zip64.centralOffset + zip64.centralSize) ||
        zip64.centralOffset + zip64.centralSize !== zip64EocdOffset
    ) {
        throw new Error('ZIP64 central directory bounds are inconsistent');
    }
    assertZip64MatchesStandardEocd(eocd, zip64);
    if (zip64.totalEntries > MAX_ENTRIES) {
        throw new Error(`ZIP entry count exceeds ${String(MAX_ENTRIES)}`);
    }
    if (zip64.centralSize > maxCentralDirectoryBytes) {
        throw new Error(`ZIP central directory exceeds maximum size (${String(maxCentralDirectoryBytes)} bytes)`);
    }
    return { totalEntries: zip64.totalEntries, centralSize: zip64.centralSize, centralOffset: zip64.centralOffset };
}

function validateStandardEndRecord(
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

async function parseEndRecord(input: {
    source: RandomAccessZipSource;
    tail: Uint8Array;
    tailStart: number;
    maxCentralDirectoryBytes: number;
    checkContinue?: () => void;
}): Promise<{ totalEntries: number; centralSize: number; centralOffset: number }> {
    const { source, tail, tailStart, maxCentralDirectoryBytes, checkContinue } = input;
    const eocd = readStandardEocdFields(tail, tailStart);
    const locatorOffset = eocd.eocdOffset - ZIP64_LOCATOR_BYTES;
    const locatorBytes =
        locatorOffset >= 0
            ? await readTailOrRange({
                  source,
                  tail,
                  tailStart,
                  start: locatorOffset,
                  end: eocd.eocdOffset,
                  checkContinue,
              })
            : null;
    const hasLocatorSignature =
        locatorBytes !== null &&
        new DataView(locatorBytes.buffer, locatorBytes.byteOffset, locatorBytes.byteLength).getUint32(0, true) ===
            ZIP64_LOCATOR_SIGNATURE;

    if (eocd.hasZip64Sentinel && !hasLocatorSignature) {
        throw new Error('ZIP64 end-of-central-directory locator is missing');
    }
    if (hasLocatorSignature && locatorBytes !== null) {
        return resolveZip64EndRecord({
            source,
            tail,
            tailStart,
            locatorBytes,
            locatorOffset,
            eocd,
            maxCentralDirectoryBytes,
            checkContinue,
        });
    }
    return validateStandardEndRecord(eocd, maxCentralDirectoryBytes);
}

function resolveReaderLimits(options: {
    maxArchiveBytes?: number;
    maxEntryBytes?: number;
    maxCentralDirectoryBytes?: number;
}): { maxArchiveBytes: number; maxEntryBytes: number; maxCentralDirectoryBytes: number } {
    const maxArchiveBytes = options.maxArchiveBytes ?? MAX_GUARDED_ZIP_BYTES;
    const maxEntryBytes = options.maxEntryBytes ?? MAX_ENTRY_UNCOMPRESSED_BYTES;
    const maxCentralDirectoryBytes = options.maxCentralDirectoryBytes ?? MAX_CENTRAL_DIRECTORY_BYTES;
    if (!Number.isSafeInteger(maxArchiveBytes) || maxArchiveBytes < 1) {
        throw new Error(`Invalid maxArchiveBytes: ${String(maxArchiveBytes)}`);
    }
    if (!Number.isSafeInteger(maxEntryBytes) || maxEntryBytes < 1) {
        throw new Error(`Invalid maxEntryBytes: ${String(maxEntryBytes)}`);
    }
    if (!Number.isSafeInteger(maxCentralDirectoryBytes) || maxCentralDirectoryBytes < 1) {
        throw new Error(`Invalid maxCentralDirectoryBytes: ${String(maxCentralDirectoryBytes)}`);
    }
    return { maxArchiveBytes, maxEntryBytes, maxCentralDirectoryBytes };
}

export async function readRandomAccessZip(
    source: RandomAccessZipSource,
    options: {
        checkContinue?: () => void;
        maxArchiveBytes?: number;
        maxEntryBytes?: number;
        maxCentralDirectoryBytes?: number;
    } = {}
): Promise<RandomAccessZipReader> {
    const { maxArchiveBytes, maxEntryBytes, maxCentralDirectoryBytes } = resolveReaderLimits(options);
    if (!Number.isSafeInteger(source.size) || source.size < END_BYTES) {
        throw new Error('Input is not a supported ZIP archive');
    }
    if (source.size > maxArchiveBytes) {
        throw new Error(`ZIP archive byte limit exceeds ${String(maxArchiveBytes)}`);
    }
    const tailStart = Math.max(0, source.size - MAX_EOCD_SEARCH_BYTES);
    const tail = await readExactRange(source, tailStart, source.size, options.checkContinue);
    const { totalEntries, centralSize, centralOffset } = await parseEndRecord({
        source,
        tail,
        tailStart,
        maxCentralDirectoryBytes,
        checkContinue: options.checkContinue,
    });

    const centralBytes = await readExactRange(
        source,
        centralOffset,
        centralOffset + centralSize,
        options.checkContinue
    );
    const { entries, entryOrder, maxDataEndByPath } = parseCentralDirectory(
        centralBytes,
        totalEntries,
        centralOffset,
        { maxArchiveBytes, maxEntryBytes }
    );

    return {
        size: source.size,
        entries,
        entryOrder,
        readEntryBytes: (path, entryOptions) =>
            readZipEntryBytes({
                source,
                entries,
                maxDataEndByPath,
                centralOffset,
                defaultMaxEntryBytes: maxEntryBytes,
                path,
                entryOptions,
            }),
        streamEntry: (path, onChunk, entryOptions) =>
            streamZipEntry({ source, entries, maxDataEndByPath, centralOffset, path, onChunk, entryOptions }),
    };
}
