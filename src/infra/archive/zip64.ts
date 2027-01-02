export const ZIP64_VERSION = 45;
export const ZIP64_SENTINEL_16 = 0xffff;
export const ZIP64_SENTINEL_32 = 0xffffffff;
export const ZIP64_EXTRA_HEADER_ID = 0x0001;
export const ZIP64_EOCD_SIGNATURE = 0x06064b50;
export const ZIP64_EOCD_FIXED_BYTES = 56;
export const ZIP64_EOCD_MIN_RECORD_SIZE = 44;
export const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
export const ZIP64_LOCATOR_BYTES = 20;
export const MAX_CENTRAL_DIRECTORY_BYTES = 32 * 1024 * 1024;

const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export type Zip64ExtraNeeds = {
    uncompressedSize: boolean;
    compressedSize: boolean;
    localHeaderOffset: boolean;
    diskStart: boolean;
};

export type Zip64ExtraValues = {
    uncompressedSize?: number;
    compressedSize?: number;
    localHeaderOffset?: number;
    diskStart?: number;
};

export function assertSafeZipInteger(value: number, label: string): void {
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new Error(`${label} must be a non-negative safe integer: ${String(value)}`);
    }
}

export function bigUint64ToSafeNumber(value: bigint, label: string): number {
    if (value < 0n || value > MAX_SAFE_INTEGER_BIGINT) {
        throw new Error(`${label} exceeds Number.MAX_SAFE_INTEGER: ${value.toString()}`);
    }
    return Number(value);
}

export function needsZip64Field32(value: number): boolean {
    return value >= ZIP64_SENTINEL_32;
}

export function needsZip64Field16(value: number): boolean {
    return value >= ZIP64_SENTINEL_16;
}

export function buildZip64LocalExtra(byteLength: number): Uint8Array<ArrayBuffer> {
    assertSafeZipInteger(byteLength, 'ZIP64 local byteLength');
    if (!needsZip64Field32(byteLength)) {
        return new Uint8Array(new ArrayBuffer(0));
    }
    const extra = new Uint8Array(new ArrayBuffer(20));
    const view = new DataView(extra.buffer);
    view.setUint16(0, ZIP64_EXTRA_HEADER_ID, true);
    view.setUint16(2, 16, true);
    view.setBigUint64(4, BigInt(byteLength), true);
    view.setBigUint64(12, BigInt(byteLength), true);
    return extra;
}

export function buildZip64CentralExtra(byteLength: number, localHeaderOffset: number): Uint8Array<ArrayBuffer> {
    assertSafeZipInteger(byteLength, 'ZIP64 central byteLength');
    assertSafeZipInteger(localHeaderOffset, 'ZIP64 central localHeaderOffset');
    const needSizes = needsZip64Field32(byteLength);
    const needOffset = needsZip64Field32(localHeaderOffset);
    if (!needSizes && !needOffset) {
        return new Uint8Array(new ArrayBuffer(0));
    }
    const dataSize = (needSizes ? 16 : 0) + (needOffset ? 8 : 0);
    const extra = new Uint8Array(new ArrayBuffer(4 + dataSize));
    const view = new DataView(extra.buffer);
    view.setUint16(0, ZIP64_EXTRA_HEADER_ID, true);
    view.setUint16(2, dataSize, true);
    let cursor = 4;
    if (needSizes) {
        view.setBigUint64(cursor, BigInt(byteLength), true);
        view.setBigUint64(cursor + 8, BigInt(byteLength), true);
        cursor += 16;
    }
    if (needOffset) {
        view.setBigUint64(cursor, BigInt(localHeaderOffset), true);
    }
    return extra;
}

export function buildZip64EndRecords(
    entryCount: number,
    centralDirBytes: number,
    centralDirOffset: number,
    zip64EocdOffset: number
): Uint8Array<ArrayBuffer> {
    assertSafeZipInteger(entryCount, 'ZIP64 entryCount');
    assertSafeZipInteger(centralDirBytes, 'ZIP64 centralDirBytes');
    assertSafeZipInteger(centralDirOffset, 'ZIP64 centralDirOffset');
    assertSafeZipInteger(zip64EocdOffset, 'ZIP64 zip64EocdOffset');

    const out = new Uint8Array(new ArrayBuffer(ZIP64_EOCD_FIXED_BYTES + ZIP64_LOCATOR_BYTES));
    const view = new DataView(out.buffer);

    view.setUint32(0, ZIP64_EOCD_SIGNATURE, true);
    view.setBigUint64(4, BigInt(ZIP64_EOCD_MIN_RECORD_SIZE), true);
    view.setUint16(12, ZIP64_VERSION, true);
    view.setUint16(14, ZIP64_VERSION, true);
    view.setUint32(16, 0, true);
    view.setUint32(20, 0, true);
    view.setBigUint64(24, BigInt(entryCount), true);
    view.setBigUint64(32, BigInt(entryCount), true);
    view.setBigUint64(40, BigInt(centralDirBytes), true);
    view.setBigUint64(48, BigInt(centralDirOffset), true);

    view.setUint32(ZIP64_EOCD_FIXED_BYTES, ZIP64_LOCATOR_SIGNATURE, true);
    view.setUint32(ZIP64_EOCD_FIXED_BYTES + 4, 0, true);
    view.setBigUint64(ZIP64_EOCD_FIXED_BYTES + 8, BigInt(zip64EocdOffset), true);
    view.setUint32(ZIP64_EOCD_FIXED_BYTES + 16, 1, true);
    return out;
}

function readZip64ExtraBlock(
    view: DataView,
    dataStart: number,
    dataSize: number,
    needs: Zip64ExtraNeeds
): Zip64ExtraValues {
    const requiredBytes =
        (needs.uncompressedSize ? 8 : 0) +
        (needs.compressedSize ? 8 : 0) +
        (needs.localHeaderOffset ? 8 : 0) +
        (needs.diskStart ? 4 : 0);
    if (dataSize < requiredBytes) {
        throw new Error('ZIP64 extra field is truncated');
    }
    const result: Zip64ExtraValues = {};
    let cursor = dataStart;
    if (needs.uncompressedSize) {
        result.uncompressedSize = bigUint64ToSafeNumber(view.getBigUint64(cursor, true), 'ZIP64 uncompressedSize');
        cursor += 8;
    }
    if (needs.compressedSize) {
        result.compressedSize = bigUint64ToSafeNumber(view.getBigUint64(cursor, true), 'ZIP64 compressedSize');
        cursor += 8;
    }
    if (needs.localHeaderOffset) {
        result.localHeaderOffset = bigUint64ToSafeNumber(view.getBigUint64(cursor, true), 'ZIP64 localHeaderOffset');
        cursor += 8;
    }
    if (needs.diskStart) {
        result.diskStart = view.getUint32(cursor, true);
    }
    return result;
}

export function parseZip64ExtraField(extraBytes: Uint8Array, needs: Zip64ExtraNeeds): Zip64ExtraValues {
    const view = new DataView(extraBytes.buffer, extraBytes.byteOffset, extraBytes.byteLength);
    const anyNeeded = needs.uncompressedSize || needs.compressedSize || needs.localHeaderOffset || needs.diskStart;
    let offset = 0;
    let found: Zip64ExtraValues | null = null;

    while (offset < extraBytes.byteLength) {
        if (offset + 4 > extraBytes.byteLength) {
            throw new Error('ZIP extra field header is truncated');
        }
        const headerId = view.getUint16(offset, true);
        const dataSize = view.getUint16(offset + 2, true);
        const dataStart = offset + 4;
        const dataEnd = dataStart + dataSize;
        if (dataEnd > extraBytes.byteLength) {
            throw new Error('ZIP extra field extends beyond bounds');
        }
        if (headerId === ZIP64_EXTRA_HEADER_ID) {
            if (found !== null) {
                throw new Error('Duplicate ZIP64 extra field');
            }
            found = readZip64ExtraBlock(view, dataStart, dataSize, needs);
        }
        offset = dataEnd;
    }

    if (anyNeeded && found === null) {
        throw new Error('Missing ZIP64 extra field');
    }
    return found ?? {};
}

export function parseZip64Locator(bytes: Uint8Array): { zip64EocdOffset: number } {
    if (bytes.byteLength < ZIP64_LOCATOR_BYTES) {
        throw new Error('ZIP64 end-of-central-directory locator is truncated');
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0, true) !== ZIP64_LOCATOR_SIGNATURE) {
        throw new Error('Invalid ZIP64 end-of-central-directory locator signature');
    }
    const disk = view.getUint32(4, true);
    const totalDisks = view.getUint32(16, true);
    if (disk !== 0 || totalDisks !== 1) {
        throw new Error('ZIP64 multi-disk archives are not supported');
    }
    const zip64EocdOffset = bigUint64ToSafeNumber(view.getBigUint64(8, true), 'ZIP64 EOCD offset');
    return { zip64EocdOffset };
}

export function parseZip64EndRecord(bytes: Uint8Array): {
    recordSize: number;
    totalEntries: number;
    centralSize: number;
    centralOffset: number;
} {
    if (bytes.byteLength < ZIP64_EOCD_FIXED_BYTES) {
        throw new Error('ZIP64 end-of-central-directory record is truncated');
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0, true) !== ZIP64_EOCD_SIGNATURE) {
        throw new Error('Invalid ZIP64 end-of-central-directory record signature');
    }
    const recordSize = bigUint64ToSafeNumber(view.getBigUint64(4, true), 'ZIP64 EOCD recordSize');
    if (recordSize < ZIP64_EOCD_MIN_RECORD_SIZE) {
        throw new Error('ZIP64 end-of-central-directory record size is invalid');
    }
    const disk = view.getUint32(16, true);
    const centralDisk = view.getUint32(20, true);
    if (disk !== 0 || centralDisk !== 0) {
        throw new Error('ZIP64 multi-disk archives are not supported');
    }
    const entriesOnDisk = bigUint64ToSafeNumber(view.getBigUint64(24, true), 'ZIP64 entriesOnDisk');
    const totalEntries = bigUint64ToSafeNumber(view.getBigUint64(32, true), 'ZIP64 totalEntries');
    if (entriesOnDisk !== totalEntries) {
        throw new Error('ZIP64 entry counts are inconsistent');
    }
    const centralSize = bigUint64ToSafeNumber(view.getBigUint64(40, true), 'ZIP64 centralSize');
    const centralOffset = bigUint64ToSafeNumber(view.getBigUint64(48, true), 'ZIP64 centralOffset');
    return { recordSize, totalEntries, centralSize, centralOffset };
}
