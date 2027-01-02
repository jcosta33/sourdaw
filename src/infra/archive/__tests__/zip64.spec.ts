import { describe, expect, it } from 'vitest';

import {
    assertSafeZipInteger,
    bigUint64ToSafeNumber,
    buildZip64CentralExtra,
    buildZip64EndRecords,
    buildZip64LocalExtra,
    needsZip64Field16,
    needsZip64Field32,
    parseZip64EndRecord,
    parseZip64ExtraField,
    parseZip64Locator,
    ZIP64_EOCD_FIXED_BYTES,
    ZIP64_EXTRA_HEADER_ID,
    ZIP64_LOCATOR_BYTES,
    ZIP64_SENTINEL_16,
    ZIP64_SENTINEL_32,
} from '../zip64';

describe('zip64 helpers', () => {
    it('keeps 32-bit boundary values free of ZIP64 extra blocks and switches at 0xffffffff', () => {
        expect(needsZip64Field32(0xfffffffe)).toBe(false);
        expect(needsZip64Field32(ZIP64_SENTINEL_32)).toBe(true);
        expect(needsZip64Field16(0xfffe)).toBe(false);
        expect(needsZip64Field16(ZIP64_SENTINEL_16)).toBe(true);

        expect(buildZip64LocalExtra(0xfffffffe).byteLength).toBe(0);
        expect(buildZip64CentralExtra(0xfffffffe, 0xfffffffe).byteLength).toBe(0);

        const localBoundary = buildZip64LocalExtra(ZIP64_SENTINEL_32);
        expect(localBoundary.byteLength).toBe(20);
        expect(
            parseZip64ExtraField(localBoundary, {
                uncompressedSize: true,
                compressedSize: true,
                localHeaderOffset: false,
                diskStart: false,
            })
        ).toEqual({
            uncompressedSize: ZIP64_SENTINEL_32,
            compressedSize: ZIP64_SENTINEL_32,
        });
    });

    it('round-trips 5 GiB and Number.MAX_SAFE_INTEGER through extra fields and end records', () => {
        const fiveGib = 5 * 1024 * 1024 * 1024;
        const local5g = buildZip64LocalExtra(fiveGib);
        expect(
            parseZip64ExtraField(local5g, {
                uncompressedSize: true,
                compressedSize: true,
                localHeaderOffset: false,
                diskStart: false,
            })
        ).toEqual({ uncompressedSize: fiveGib, compressedSize: fiveGib });

        const centralSizeOnly = buildZip64CentralExtra(fiveGib, 1024);
        expect(centralSizeOnly.byteLength).toBe(20);
        expect(
            parseZip64ExtraField(centralSizeOnly, {
                uncompressedSize: true,
                compressedSize: true,
                localHeaderOffset: false,
                diskStart: false,
            })
        ).toEqual({ uncompressedSize: fiveGib, compressedSize: fiveGib });

        const centralOffsetOnly = buildZip64CentralExtra(128, fiveGib);
        expect(centralOffsetOnly.byteLength).toBe(12);
        expect(
            parseZip64ExtraField(centralOffsetOnly, {
                uncompressedSize: false,
                compressedSize: false,
                localHeaderOffset: true,
                diskStart: false,
            })
        ).toEqual({ localHeaderOffset: fiveGib });

        const centralMax = buildZip64CentralExtra(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
        expect(centralMax.byteLength).toBe(28);
        expect(
            parseZip64ExtraField(centralMax, {
                uncompressedSize: true,
                compressedSize: true,
                localHeaderOffset: true,
                diskStart: false,
            })
        ).toEqual({
            uncompressedSize: Number.MAX_SAFE_INTEGER,
            compressedSize: Number.MAX_SAFE_INTEGER,
            localHeaderOffset: Number.MAX_SAFE_INTEGER,
        });

        const endRecords = buildZip64EndRecords(3, 256, fiveGib, fiveGib + 256);
        expect(endRecords.byteLength).toBe(ZIP64_EOCD_FIXED_BYTES + ZIP64_LOCATOR_BYTES);
        expect(parseZip64EndRecord(endRecords.subarray(0, ZIP64_EOCD_FIXED_BYTES))).toEqual({
            recordSize: 44,
            totalEntries: 3,
            centralSize: 256,
            centralOffset: fiveGib,
        });
        expect(parseZip64Locator(endRecords.subarray(ZIP64_EOCD_FIXED_BYTES))).toEqual({
            zip64EocdOffset: fiveGib + 256,
        });
    });

    it('rejects unsafe integers, overflowing BigInt64 fields, truncated TLVs, and invalid ZIP64 records', () => {
        expect(() => assertSafeZipInteger(-1, 'offset')).toThrow();
        expect(() => assertSafeZipInteger(1.5, 'offset')).toThrow();
        expect(() => assertSafeZipInteger(Number.MAX_SAFE_INTEGER + 1, 'offset')).toThrow();
        expect(() => bigUint64ToSafeNumber(BigInt(Number.MAX_SAFE_INTEGER) + 1n, 'size')).toThrow(
            /MAX_SAFE_INTEGER/
        );

        // Truncated TLV header
        expect(() =>
            parseZip64ExtraField(new Uint8Array([0x01, 0x00, 0x10]), {
                uncompressedSize: true,
                compressedSize: false,
                localHeaderOffset: false,
                diskStart: false,
            })
        ).toThrow(/truncated/i);

        // TLV extending beyond bounds
        expect(() =>
            parseZip64ExtraField(new Uint8Array([0x01, 0x00, 0x10, 0x00, 1, 2, 3, 4]), {
                uncompressedSize: true,
                compressedSize: false,
                localHeaderOffset: false,
                diskStart: false,
            })
        ).toThrow(/beyond bounds/i);

        // Missing 0x0001 when another TLV block is present
        expect(() =>
            parseZip64ExtraField(new Uint8Array([0x55, 0x54, 0x02, 0x00, 0xaa, 0xbb]), {
                uncompressedSize: true,
                compressedSize: false,
                localHeaderOffset: false,
                diskStart: false,
            })
        ).toThrow(/Missing ZIP64 extra field/i);

        // Truncated 0x0001 payload
        const shortZip64Extra = new Uint8Array(12);
        const shortView = new DataView(shortZip64Extra.buffer);
        shortView.setUint16(0, ZIP64_EXTRA_HEADER_ID, true);
        shortView.setUint16(2, 8, true);
        expect(() =>
            parseZip64ExtraField(shortZip64Extra, {
                uncompressedSize: true,
                compressedSize: true,
                localHeaderOffset: false,
                diskStart: false,
            })
        ).toThrow(/truncated/i);

        // Overflowing uint64 inside 0x0001
        const overflowExtra = buildZip64LocalExtra(ZIP64_SENTINEL_32);
        new DataView(overflowExtra.buffer).setBigUint64(4, BigInt(Number.MAX_SAFE_INTEGER) + 1n, true);
        expect(() =>
            parseZip64ExtraField(overflowExtra, {
                uncompressedSize: true,
                compressedSize: true,
                localHeaderOffset: false,
                diskStart: false,
            })
        ).toThrow(/MAX_SAFE_INTEGER/);

        const validEnd = buildZip64EndRecords(2, 100, 200, 300);
        const badLocatorSig = validEnd.slice(ZIP64_EOCD_FIXED_BYTES);
        new DataView(badLocatorSig.buffer).setUint32(0, 0xdeadbeef, true);
        expect(() => parseZip64Locator(badLocatorSig)).toThrow(/signature/i);

        const badLocatorDisk = validEnd.slice(ZIP64_EOCD_FIXED_BYTES);
        new DataView(badLocatorDisk.buffer).setUint32(4, 1, true);
        expect(() => parseZip64Locator(badLocatorDisk)).toThrow(/multi-disk/i);

        const badLocatorTotalDisks = validEnd.slice(ZIP64_EOCD_FIXED_BYTES);
        new DataView(badLocatorTotalDisks.buffer).setUint32(16, 2, true);
        expect(() => parseZip64Locator(badLocatorTotalDisks)).toThrow(/multi-disk/i);

        const badEocdSig = validEnd.slice(0, ZIP64_EOCD_FIXED_BYTES);
        new DataView(badEocdSig.buffer).setUint32(0, 0xdeadbeef, true);
        expect(() => parseZip64EndRecord(badEocdSig)).toThrow(/signature/i);

        const badEocdDisk = validEnd.slice(0, ZIP64_EOCD_FIXED_BYTES);
        new DataView(badEocdDisk.buffer).setUint32(16, 1, true);
        expect(() => parseZip64EndRecord(badEocdDisk)).toThrow(/multi-disk/i);

        const badEocdCountMismatch = validEnd.slice(0, ZIP64_EOCD_FIXED_BYTES);
        new DataView(badEocdCountMismatch.buffer).setBigUint64(24, 5n, true);
        expect(() => parseZip64EndRecord(badEocdCountMismatch)).toThrow(/inconsistent/i);

        // Duplicate 0x0001 extra block
        const singleBlock = buildZip64LocalExtra(ZIP64_SENTINEL_32);
        const dupBlocks = new Uint8Array(singleBlock.byteLength * 2);
        dupBlocks.set(singleBlock, 0);
        dupBlocks.set(singleBlock, singleBlock.byteLength);
        expect(() =>
            parseZip64ExtraField(dupBlocks, {
                uncompressedSize: true,
                compressedSize: true,
                localHeaderOffset: false,
                diskStart: false,
            })
        ).toThrow(/Duplicate ZIP64 extra field/i);

        // ZIP64 EOCD recordSize < 44
        const badEocdRecordSize = validEnd.slice(0, ZIP64_EOCD_FIXED_BYTES);
        new DataView(badEocdRecordSize.buffer).setBigUint64(4, 43n, true);
        expect(() => parseZip64EndRecord(badEocdRecordSize)).toThrow(/record size is invalid/i);

        // ZIP64 EOCD centralDisk !== 0
        const badEocdCentralDisk = validEnd.slice(0, ZIP64_EOCD_FIXED_BYTES);
        new DataView(badEocdCentralDisk.buffer).setUint32(20, 1, true);
        expect(() => parseZip64EndRecord(badEocdCentralDisk)).toThrow(/multi-disk/i);
    });
});
