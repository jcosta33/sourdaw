import { describe, expect, it } from 'vitest';

import { createCrc32 } from '../crc32';
import { createStreamingStoreZipWriter } from '../createStreamingStoreZipWriter';
import {
    createFloat32WavChannelStreamDecoder,
    createFloat32WavStreamDecoder,
    FLOAT32_WAV_HEADER_BYTES,
    streamFloat32Wav,
} from '../float32WavCodec';
import { blobToRandomAccessZipSource, readRandomAccessZip, type RandomAccessZipSource } from '../readRandomAccessZip';
import {
    buildZip64CentralExtra,
    buildZip64EndRecords,
    buildZip64LocalExtra,
    MAX_CENTRAL_DIRECTORY_BYTES,
    ZIP64_EOCD_SIGNATURE,
    ZIP64_LOCATOR_SIGNATURE,
    ZIP64_SENTINEL_16,
    ZIP64_SENTINEL_32,
    ZIP64_VERSION,
} from '../zip64';

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const out = new Uint8Array(new ArrayBuffer(total));
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return out;
}

function bytesToSource(bytes: Uint8Array): RandomAccessZipSource {
    return {
        size: bytes.byteLength,
        async slice(start: number, end: number): Promise<Uint8Array<ArrayBuffer>> {
            return bytes.slice(start, end);
        },
    };
}

function crc32Of(bytes: Uint8Array): number {
    const crc = createCrc32();
    crc.update(bytes);
    return crc.digest();
}

type TestBuffer = {
    numberOfChannels: number;
    length: number;
    sampleRate: number;
    channels: Float32Array[];
    copyToChannel: (source: Float32Array<ArrayBuffer>, channelNumber: number, bufferOffset?: number) => void;
};

function createTestBuffer(numberOfChannels: number, length: number, sampleRate: number): TestBuffer {
    const channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
    return {
        numberOfChannels,
        length,
        sampleRate,
        channels,
        copyToChannel(source: Float32Array<ArrayBuffer>, channelNumber: number, bufferOffset = 0): void {
            channels[channelNumber]!.set(source, bufferOffset);
        },
    };
}

function buildCentralZipEntry(options: {
    path: string;
    data: Uint8Array;
    flags?: number;
    compression?: number;
    creator?: number;
    unixMode?: number;
    crcOverride?: number;
}): Uint8Array<ArrayBuffer> {
    const nameBytes = new TextEncoder().encode(options.path);
    const flags = options.flags ?? 0x0800;
    const compression = options.compression ?? 0;
    const crc = options.crcOverride ?? crc32Of(options.data);
    const creator = options.creator ?? 0;
    const unixMode = options.unixMode ?? 0;

    const local = new Uint8Array(new ArrayBuffer(30 + nameBytes.byteLength + options.data.byteLength));
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, compression, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, options.data.byteLength, true);
    lv.setUint32(22, options.data.byteLength, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    local.set(nameBytes, 30);
    local.set(options.data, 30 + nameBytes.byteLength);

    const central = new Uint8Array(new ArrayBuffer(46 + nameBytes.byteLength));
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, (creator << 8) | 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, compression, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, options.data.byteLength, true);
    cv.setUint32(24, options.data.byteLength, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint32(38, unixMode << 16, true);
    cv.setUint32(42, 0, true);
    central.set(nameBytes, 46);

    const eocd = new Uint8Array(new ArrayBuffer(22));
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, 1, true);
    ev.setUint16(10, 1, true);
    ev.setUint32(12, central.byteLength, true);
    ev.setUint32(16, local.byteLength, true);

    return concatChunks([local, central, eocd]);
}

describe('streamingStoreZip and float32WavCodec', () => {
    it('round-trips UTF-8 STORE entries in order with bounded chunks', async () => {
        const chunks: Uint8Array<ArrayBuffer>[] = [];
        const writer = createStreamingStoreZipWriter({
            maxChunkBytes: 64,
            sink: (chunk) => {
                expect(chunk.byteLength).toBeLessThanOrEqual(64);
                chunks.push(chunk);
            },
        });
        const payloadA = new TextEncoder().encode('hello café world '.repeat(20));
        const payloadB = new TextEncoder().encode('{"manifest":true}');

        await writer.beginEntry({ path: 'media/café.txt', byteLength: payloadA.byteLength, crc32: crc32Of(payloadA) });
        await writer.write(payloadA);
        await writer.endEntry();
        await writer.beginEntry({ path: 'manifest.json', byteLength: payloadB.byteLength, crc32: crc32Of(payloadB) });
        await writer.write(payloadB);
        await writer.endEntry();
        await writer.finish();

        const archive = concatChunks(chunks);
        const zip = await readRandomAccessZip(blobToRandomAccessZipSource(new Blob([archive])));
        expect(zip.entryOrder).toEqual(['media/café.txt', 'manifest.json']);
        expect(Array.from(await zip.readEntryBytes('media/café.txt'))).toEqual(Array.from(payloadA));

        const streamed: Uint8Array[] = [];
        await zip.streamEntry(
            'media/café.txt',
            (chunk) => {
                streamed.push(chunk);
            },
            { windowBytes: 37 }
        );
        expect(Array.from(concatChunks(streamed))).toEqual(Array.from(payloadA));
    });

    it('rejects unsafe paths, duplicates, symlinks, encryption, data descriptors, and CRC corruption', async () => {
        const data = new Uint8Array([1, 2, 3, 4]);
        for (const badPath of ['../evil.txt', '/abs.txt', 'C:/win.txt', 'a\\b.txt', 'nested.zip', 'a//b.txt']) {
            const writer = createStreamingStoreZipWriter({ sink: () => undefined });
            await expect(writer.beginEntry({ path: badPath, byteLength: 4, crc32: crc32Of(data) })).rejects.toThrow();
        }

        const dupWriter = createStreamingStoreZipWriter({ sink: () => undefined });
        await dupWriter.beginEntry({ path: 'a.txt', byteLength: 4, crc32: crc32Of(data) });
        await dupWriter.write(data);
        await dupWriter.endEntry();
        await expect(dupWriter.beginEntry({ path: 'a.txt', byteLength: 4, crc32: crc32Of(data) })).rejects.toThrow(
            /Duplicate/
        );

        const symlinkZip = buildCentralZipEntry({
            path: 'link.txt',
            data,
            creator: 3,
            unixMode: 0xa1ff,
        });
        await expect(readRandomAccessZip(bytesToSource(symlinkZip))).rejects.toThrow(/symbolic link/i);

        const encryptedZip = buildCentralZipEntry({ path: 'secret.txt', data, flags: 0x0801 });
        await expect(readRandomAccessZip(bytesToSource(encryptedZip))).rejects.toThrow(/encrypted/i);

        const descriptorZip = buildCentralZipEntry({ path: 'desc.txt', data, flags: 0x0808 });
        await expect(readRandomAccessZip(bytesToSource(descriptorZip))).rejects.toThrow(/data-descriptor/i);

        const badCrcZip = buildCentralZipEntry({ path: 'bad.txt', data, crcOverride: 0xdeadbeef });
        const zip = await readRandomAccessZip(bytesToSource(badCrcZip));
        await expect(zip.readEntryBytes('bad.txt')).rejects.toThrow(/CRC/);
    });

    it('encodes and decodes Float32 WAV across arbitrary 1-byte and 5-byte straddling chunk boundaries', async () => {
        const left = new Float32Array([0, 0.25, -0.5, 0.75, -1, 0.125, -0.33333334]);
        const right = new Float32Array([1, -0.75, 0.5, -0.25, 0.0625, -0.9, 0.42]);
        const channels = [left, right];

        const chunks: Uint8Array<ArrayBuffer>[] = [];
        const summary = await streamFloat32Wav(
            {
                sampleRate: 48_000,
                numberOfChannels: 2,
                length: left.length,
                readChannelSlice: (ch, start, count) => channels[ch]!.subarray(start, start + count),
            },
            (chunk) => {
                chunks.push(chunk);
            },
            { blockFrames: 3 }
        );
        const wav = concatChunks(chunks);
        expect(wav.byteLength).toBe(FLOAT32_WAV_HEADER_BYTES + left.length * 2 * 4);
        expect(summary.byteLength).toBe(wav.byteLength);

        for (const step of [1, 5, 13, wav.byteLength]) {
            const decoder = createFloat32WavStreamDecoder(createTestBuffer);
            for (let offset = 0; offset < wav.byteLength; offset += step) {
                decoder.push(wav.subarray(offset, Math.min(offset + step, wav.byteLength)));
            }
            const { buffer, header } = decoder.finish();
            expect(header).toEqual({
                sampleRate: 48_000,
                numberOfChannels: 2,
                length: left.length,
                dataSize: left.length * 8,
            });
            expect(buffer.channels[0]).toEqual(left);
            expect(buffer.channels[1]).toEqual(right);
        }

        const extractedChunks: Uint8Array<ArrayBuffer>[] = [];
        const chDecoder = createFloat32WavChannelStreamDecoder(1, async (bytes) => {
            extractedChunks.push(bytes);
        });
        for (let offset = 0; offset < wav.byteLength; offset += 7) {
            await chDecoder.push(wav.subarray(offset, Math.min(offset + 7, wav.byteLength)));
        }
        await chDecoder.finish();
        const rightBytes = concatChunks(extractedChunks);
        expect(new Float32Array(rightBytes.buffer)).toEqual(right);
    });

    it('rejects non-Float32 PCM WAV and truncated WAV streams', async () => {
        const left = new Float32Array([0.1, 0.2, 0.3, 0.4]);
        const chunks: Uint8Array<ArrayBuffer>[] = [];
        await streamFloat32Wav(
            {
                sampleRate: 44_100,
                numberOfChannels: 1,
                length: left.length,
                readChannelSlice: (_ch, start, count) => left.subarray(start, start + count),
            },
            (chunk) => {
                chunks.push(chunk);
            }
        );
        const wav = concatChunks(chunks);

        const pcm16 = wav.slice();
        new DataView(pcm16.buffer).setUint16(20, 1, true);
        const formatDecoder = createFloat32WavStreamDecoder(createTestBuffer);
        expect(() => formatDecoder.push(pcm16)).toThrow(/IEEE Float32/);

        const truncated = wav.subarray(0, wav.byteLength - 4);
        const truncDecoder = createFloat32WavStreamDecoder(createTestBuffer);
        truncDecoder.push(truncated);
        expect(() => truncDecoder.finish()).toThrow(/Incomplete IEEE Float32 WAV/);
    });

    it('rejects duplicate entries and overlapping or past-central-directory entry ranges on read', async () => {
        const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
        const nameA = new TextEncoder().encode('a.bin');
        const nameB = new TextEncoder().encode('b.bin');
        const crc = crc32Of(payload);

        function localEntry(name: Uint8Array, data: Uint8Array): Uint8Array<ArrayBuffer> {
            const buf = new Uint8Array(new ArrayBuffer(30 + name.byteLength + data.byteLength));
            const view = new DataView(buf.buffer);
            view.setUint32(0, 0x04034b50, true);
            view.setUint16(4, 20, true);
            view.setUint16(6, 0x0800, true);
            view.setUint16(8, 0, true);
            view.setUint32(14, crc32Of(data), true);
            view.setUint32(18, data.byteLength, true);
            view.setUint32(22, data.byteLength, true);
            view.setUint16(26, name.byteLength, true);
            buf.set(name, 30);
            buf.set(data, 30 + name.byteLength);
            return buf;
        }

        function centralEntry(
            name: Uint8Array,
            dataLen: number,
            localOffset: number,
            entryCrc: number
        ): Uint8Array<ArrayBuffer> {
            const buf = new Uint8Array(new ArrayBuffer(46 + name.byteLength));
            const view = new DataView(buf.buffer);
            view.setUint32(0, 0x02014b50, true);
            view.setUint16(4, 20, true);
            view.setUint16(6, 20, true);
            view.setUint16(8, 0x0800, true);
            view.setUint16(10, 0, true);
            view.setUint32(16, entryCrc, true);
            view.setUint32(20, dataLen, true);
            view.setUint32(24, dataLen, true);
            view.setUint16(28, name.byteLength, true);
            view.setUint32(42, localOffset, true);
            buf.set(name, 46);
            return buf;
        }

        function buildEocd(count: number, cdSize: number, cdOffset: number): Uint8Array<ArrayBuffer> {
            const eocd = new Uint8Array(new ArrayBuffer(22));
            const ev = new DataView(eocd.buffer);
            ev.setUint32(0, 0x06054b50, true);
            ev.setUint16(8, count, true);
            ev.setUint16(10, count, true);
            ev.setUint32(12, cdSize, true);
            ev.setUint32(16, cdOffset, true);
            return eocd;
        }

        const localA = localEntry(nameA, payload);
        const dupCentral = concatChunks([
            centralEntry(nameA, payload.byteLength, 0, crc),
            centralEntry(nameA, payload.byteLength, 0, crc),
        ]);
        const dupZip = concatChunks([localA, dupCentral, buildEocd(2, dupCentral.byteLength, localA.byteLength)]);
        await expect(readRandomAccessZip(bytesToSource(dupZip))).rejects.toThrow(/Duplicate/i);

        const localB = localEntry(nameB, payload);
        const overlapCentral = concatChunks([
            centralEntry(nameA, payload.byteLength, 0, crc),
            centralEntry(nameB, payload.byteLength, 10, crc),
        ]);
        const overlapZip = concatChunks([
            localA,
            localB,
            overlapCentral,
            buildEocd(2, overlapCentral.byteLength, localA.byteLength + localB.byteLength),
        ]);
        await expect(readRandomAccessZip(bytesToSource(overlapZip))).rejects.toThrow(/overlap/i);

        const pastCdCentral = centralEntry(nameA, payload.byteLength, 10, crc);
        const pastCdZip = concatChunks([
            localA,
            pastCdCentral,
            buildEocd(1, pastCdCentral.byteLength, localA.byteLength),
        ]);
        await expect(readRandomAccessZip(bytesToSource(pastCdZip))).rejects.toThrow(/overlap|central directory/i);

        // Local header with extraField pushing entry A's data past entry B's localHeaderOffset.
        const inflatedLocalA = localEntry(nameA, payload);
        new DataView(inflatedLocalA.buffer).setUint16(28, 12, true);
        const extraOverlapCentral = concatChunks([
            centralEntry(nameA, payload.byteLength, 0, crc),
            centralEntry(nameB, payload.byteLength, inflatedLocalA.byteLength, crc),
        ]);
        const extraOverlapZip = concatChunks([
            inflatedLocalA,
            localB,
            extraOverlapCentral,
            buildEocd(2, extraOverlapCentral.byteLength, inflatedLocalA.byteLength + localB.byteLength),
        ]);
        const extraOverlapReader = await readRandomAccessZip(bytesToSource(extraOverlapZip));
        await expect(extraOverlapReader.readEntryBytes('a.bin')).rejects.toThrow(/overlap/i);
    });

    it('caps createFloat32WavChannelStreamDecoder output slices to 256 KiB when fed 1 MiB stereo chunks', async () => {
        const frames = 200_000;
        const left = new Float32Array(frames);
        const right = new Float32Array(frames);
        for (let i = 0; i < frames; i += 1) {
            left[i] = i / frames;
            right[i] = -i / frames;
        }
        const channels = [left, right];
        const wavChunks: Uint8Array<ArrayBuffer>[] = [];
        await streamFloat32Wav(
            {
                sampleRate: 48_000,
                numberOfChannels: 2,
                length: frames,
                readChannelSlice: (ch, start, count) => channels[ch]!.subarray(start, start + count),
            },
            (chunk) => {
                wavChunks.push(chunk);
            },
            { blockFrames: 65_536 }
        );
        const wav = concatChunks(wavChunks);
        const emittedSizes: number[] = [];
        const emittedChunks: Uint8Array<ArrayBuffer>[] = [];
        const decoder = createFloat32WavChannelStreamDecoder(1, async (bytes) => {
            emittedSizes.push(bytes.byteLength);
            emittedChunks.push(bytes);
        });
        const ONE_MIB = 1024 * 1024;
        for (let offset = 0; offset < wav.byteLength; offset += ONE_MIB) {
            await decoder.push(wav.subarray(offset, Math.min(offset + ONE_MIB, wav.byteLength)));
        }
        await decoder.finish();
        // A 1 MiB stereo Float32 chunk holds 512 KiB per channel; without batching this would emit > 256 KiB.
        expect(emittedSizes.length).toBeGreaterThanOrEqual(4);
        expect(emittedSizes.every((size) => size <= 256 * 1024)).toBe(true);
        const merged = concatChunks(emittedChunks);
        expect(new Float32Array(merged.buffer)).toEqual(right);
    });

    it('keeps small archives standard 32-bit ZIP without ZIP64 records', async () => {
        const chunks: Uint8Array<ArrayBuffer>[] = [];
        const writer = createStreamingStoreZipWriter({
            sink: (chunk) => {
                chunks.push(chunk);
            },
        });
        const payload = new TextEncoder().encode('standard zip32 payload');
        await writer.beginEntry({ path: 'small.txt', byteLength: payload.byteLength, crc32: crc32Of(payload) });
        await writer.write(payload);
        await writer.endEntry();
        await writer.finish();

        const archive = concatChunks(chunks);
        const view = new DataView(archive.buffer);
        // Local header version needed to extract = 20
        expect(view.getUint16(4, true)).toBe(20);
        // No ZIP64 EOCD or Locator signatures in small archive
        for (let i = 0; i <= archive.byteLength - 4; i += 1) {
            const sig = view.getUint32(i, true);
            expect(sig).not.toBe(ZIP64_EOCD_SIGNATURE);
            expect(sig).not.toBe(ZIP64_LOCATOR_SIGNATURE);
        }
    });

    it('reads sparse >4 GiB ZIP64 archives when limits are lifted while preserving strict default and hostile guards', async () => {
        const fourGibPlus64 = 4 * 1024 * 1024 * 1024 + 64;
        const manifestBytes = new TextEncoder().encode('{"format":"sourdaw-portable-v1","ok":true}');
        const manifestCrc = crc32Of(manifestBytes);

        function buildSparseZip64Source(options?: {
            entry1Size?: number;
            entry2OffsetOverride?: number;
            omitZip64Locator?: boolean;
            eocdTotalEntriesOverride?: number;
            localEntry2Zip64Mismatch?: boolean;
            nonZeroDiskStart?: number;
        }): RandomAccessZipSource {
            const entry1Size = options?.entry1Size ?? fourGibPlus64;
            const name1 = new TextEncoder().encode('media/big.wav');
            const name2 = new TextEncoder().encode('manifest.json');

            const local1Extra = buildZip64LocalExtra(entry1Size);
            const local1Header = new Uint8Array(new ArrayBuffer(30 + name1.byteLength + local1Extra.byteLength));
            const l1v = new DataView(local1Header.buffer);
            l1v.setUint32(0, 0x04034b50, true);
            l1v.setUint16(4, local1Extra.byteLength > 0 ? ZIP64_VERSION : 20, true);
            l1v.setUint16(6, 0x0800, true);
            l1v.setUint32(18, local1Extra.byteLength > 0 ? ZIP64_SENTINEL_32 : entry1Size, true);
            l1v.setUint32(22, local1Extra.byteLength > 0 ? ZIP64_SENTINEL_32 : entry1Size, true);
            l1v.setUint16(26, name1.byteLength, true);
            l1v.setUint16(28, local1Extra.byteLength, true);
            local1Header.set(name1, 30);
            local1Header.set(local1Extra, 30 + name1.byteLength);

            const entry2Offset = options?.entry2OffsetOverride ?? local1Header.byteLength + entry1Size;
            let local2Extra: Uint8Array<ArrayBuffer> = new Uint8Array(new ArrayBuffer(0));
            if (options?.localEntry2Zip64Mismatch) {
                local2Extra = buildZip64LocalExtra(ZIP64_SENTINEL_32 + 99);
            }
            const local2 = new Uint8Array(
                new ArrayBuffer(30 + name2.byteLength + local2Extra.byteLength + manifestBytes.byteLength)
            );
            const l2v = new DataView(local2.buffer);
            l2v.setUint32(0, 0x04034b50, true);
            l2v.setUint16(4, options?.localEntry2Zip64Mismatch ? ZIP64_VERSION : 20, true);
            l2v.setUint16(6, 0x0800, true);
            l2v.setUint32(14, manifestCrc, true);
            l2v.setUint32(18, options?.localEntry2Zip64Mismatch ? ZIP64_SENTINEL_32 : manifestBytes.byteLength, true);
            l2v.setUint32(22, options?.localEntry2Zip64Mismatch ? ZIP64_SENTINEL_32 : manifestBytes.byteLength, true);
            l2v.setUint16(26, name2.byteLength, true);
            l2v.setUint16(28, local2Extra.byteLength, true);
            local2.set(name2, 30);
            local2.set(local2Extra, 30 + name2.byteLength);
            local2.set(manifestBytes, 30 + name2.byteLength + local2Extra.byteLength);

            const baseCentral1Extra = buildZip64CentralExtra(entry1Size, 0);
            let central1Extra = baseCentral1Extra;
            if (options?.nonZeroDiskStart !== undefined) {
                const payloadLen = baseCentral1Extra.byteLength > 0 ? baseCentral1Extra.byteLength - 4 : 0;
                const expanded = new Uint8Array(new ArrayBuffer(4 + payloadLen + 4));
                const ev1 = new DataView(expanded.buffer);
                ev1.setUint16(0, 0x0001, true);
                ev1.setUint16(2, payloadLen + 4, true);
                if (payloadLen > 0) {
                    expanded.set(baseCentral1Extra.subarray(4), 4);
                }
                ev1.setUint32(4 + payloadLen, options.nonZeroDiskStart, true);
                central1Extra = expanded;
            }
            const central1 = new Uint8Array(new ArrayBuffer(46 + name1.byteLength + central1Extra.byteLength));
            const c1v = new DataView(central1.buffer);
            c1v.setUint32(0, 0x02014b50, true);
            c1v.setUint16(4, central1Extra.byteLength > 0 ? ZIP64_VERSION : 20, true);
            c1v.setUint16(6, central1Extra.byteLength > 0 ? ZIP64_VERSION : 20, true);
            c1v.setUint16(8, 0x0800, true);
            c1v.setUint32(20, entry1Size >= ZIP64_SENTINEL_32 ? ZIP64_SENTINEL_32 : entry1Size, true);
            c1v.setUint32(24, entry1Size >= ZIP64_SENTINEL_32 ? ZIP64_SENTINEL_32 : entry1Size, true);
            c1v.setUint16(28, name1.byteLength, true);
            c1v.setUint16(30, central1Extra.byteLength, true);
            if (options?.nonZeroDiskStart !== undefined) {
                c1v.setUint16(34, ZIP64_SENTINEL_16, true);
            }
            c1v.setUint32(42, 0, true);
            central1.set(name1, 46);
            central1.set(central1Extra, 46 + name1.byteLength);

            const central2Extra = buildZip64CentralExtra(manifestBytes.byteLength, entry2Offset);
            const central2 = new Uint8Array(new ArrayBuffer(46 + name2.byteLength + central2Extra.byteLength));
            const c2v = new DataView(central2.buffer);
            c2v.setUint32(0, 0x02014b50, true);
            c2v.setUint16(4, central2Extra.byteLength > 0 ? ZIP64_VERSION : 20, true);
            c2v.setUint16(6, central2Extra.byteLength > 0 ? ZIP64_VERSION : 20, true);
            c2v.setUint16(8, 0x0800, true);
            c2v.setUint32(16, manifestCrc, true);
            c2v.setUint32(20, manifestBytes.byteLength, true);
            c2v.setUint32(24, manifestBytes.byteLength, true);
            c2v.setUint16(28, name2.byteLength, true);
            c2v.setUint16(30, central2Extra.byteLength, true);
            c2v.setUint32(42, entry2Offset >= ZIP64_SENTINEL_32 ? ZIP64_SENTINEL_32 : entry2Offset, true);
            central2.set(name2, 46);
            central2.set(central2Extra, 46 + name2.byteLength);

            const centralDir = concatChunks([central1, central2]);
            const centralOffset = Math.max(entry2Offset + local2.byteLength, local1Header.byteLength + entry1Size);
            let zip64End: Uint8Array<ArrayBuffer> = new Uint8Array(new ArrayBuffer(0));
            if (!options?.omitZip64Locator) {
                zip64End = buildZip64EndRecords(
                    2,
                    centralDir.byteLength,
                    centralOffset,
                    centralOffset + centralDir.byteLength
                );
            }

            const eocd = new Uint8Array(new ArrayBuffer(22));
            const ev = new DataView(eocd.buffer);
            ev.setUint32(0, 0x06054b50, true);
            ev.setUint16(8, options?.eocdTotalEntriesOverride ?? 2, true);
            ev.setUint16(10, options?.eocdTotalEntriesOverride ?? 2, true);
            ev.setUint32(12, centralDir.byteLength, true);
            ev.setUint32(
                16,
                centralOffset >= ZIP64_SENTINEL_32 ? ZIP64_SENTINEL_32 : centralOffset,
                true
            );

            const tailBytes = concatChunks([local2, centralDir, zip64End, eocd]);
            const tailBase = entry2Offset;
            const totalSize = centralOffset + centralDir.byteLength + zip64End.byteLength + eocd.byteLength;

            const regions = [
                { start: 0, bytes: local1Header },
                { start: tailBase, bytes: tailBytes },
            ];

            return {
                size: totalSize,
                async slice(start: number, end: number): Promise<Uint8Array<ArrayBuffer>> {
                    const out = new Uint8Array(new ArrayBuffer(end - start));
                    for (const region of regions) {
                        const regionEnd = region.start + region.bytes.byteLength;
                        const overlapStart = Math.max(start, region.start);
                        const overlapEnd = Math.min(end, regionEnd);
                        if (overlapStart < overlapEnd) {
                            out.set(
                                region.bytes.subarray(overlapStart - region.start, overlapEnd - region.start),
                                overlapStart - start
                            );
                        }
                    }
                    return out;
                },
            };
        }

        const sparse4g = buildSparseZip64Source();
        const zip = await readRandomAccessZip(sparse4g, {
            maxArchiveBytes: Number.MAX_SAFE_INTEGER,
            maxEntryBytes: Number.MAX_SAFE_INTEGER,
        });
        expect(zip.entryOrder).toEqual(['media/big.wav', 'manifest.json']);
        expect(zip.entries.get('media/big.wav')?.uncompressedSize).toBe(fourGibPlus64);
        expect(new TextDecoder().decode(await zip.readEntryBytes('manifest.json'))).toBe(
            '{"format":"sourdaw-portable-v1","ok":true}'
        );
        const streamedManifest: Uint8Array[] = [];
        await zip.streamEntry(
            'manifest.json',
            (chunk) => {
                streamedManifest.push(chunk);
            },
            { windowBytes: 11 }
        );
        expect(new TextDecoder().decode(concatChunks(streamedManifest))).toBe(
            '{"format":"sourdaw-portable-v1","ok":true}'
        );

        // Default reader limits continue rejecting >2 GiB archives and >512 MiB entries.
        await expect(readRandomAccessZip(sparse4g)).rejects.toThrow(/archive byte limit/i);
        const sparse600m = buildSparseZip64Source({ entry1Size: 600 * 1024 * 1024 });
        await expect(readRandomAccessZip(sparse600m)).rejects.toThrow(/uncompressed byte limit/i);

        // Hostile ZIP64 cases remain rejected.
        await expect(
            readRandomAccessZip(buildSparseZip64Source({ omitZip64Locator: true }), {
                maxArchiveBytes: Number.MAX_SAFE_INTEGER,
                maxEntryBytes: Number.MAX_SAFE_INTEGER,
            })
        ).rejects.toThrow(/locator is missing/i);

        await expect(
            readRandomAccessZip(buildSparseZip64Source({ eocdTotalEntriesOverride: 1 }), {
                maxArchiveBytes: Number.MAX_SAFE_INTEGER,
                maxEntryBytes: Number.MAX_SAFE_INTEGER,
            })
        ).rejects.toThrow(/inconsistent/i);

        await expect(
            readRandomAccessZip(sparse4g, {
                maxArchiveBytes: Number.MAX_SAFE_INTEGER,
                maxEntryBytes: Number.MAX_SAFE_INTEGER,
                maxCentralDirectoryBytes: 64,
            })
        ).rejects.toThrow(/central directory exceeds maximum size/i);
        expect(MAX_CENTRAL_DIRECTORY_BYTES).toBe(32 * 1024 * 1024);

        await expect(
            readRandomAccessZip(buildSparseZip64Source({ entry2OffsetOverride: fourGibPlus64 }), {
                maxArchiveBytes: Number.MAX_SAFE_INTEGER,
                maxEntryBytes: Number.MAX_SAFE_INTEGER,
            })
        ).rejects.toThrow(/overlap/i);

        await expect(
            readRandomAccessZip(buildSparseZip64Source({ nonZeroDiskStart: 1 }), {
                maxArchiveBytes: Number.MAX_SAFE_INTEGER,
                maxEntryBytes: Number.MAX_SAFE_INTEGER,
            })
        ).rejects.toThrow(/Multi-disk/i);

        const mismatchReader = await readRandomAccessZip(
            buildSparseZip64Source({ localEntry2Zip64Mismatch: true }),
            {
                maxArchiveBytes: Number.MAX_SAFE_INTEGER,
                maxEntryBytes: Number.MAX_SAFE_INTEGER,
            }
        );
        await expect(mismatchReader.readEntryBytes('manifest.json')).rejects.toThrow(/metadata disagree/i);
    });

    it('ignores ZIP64 locator magic inside a standard ZIP32 central directory comment abutting EOCD', async () => {
        const data = new TextEncoder().encode('zip32 with 0x07064b50 comment');
        const nameBytes = new TextEncoder().encode('note.txt');
        const crc = crc32Of(data);

        const local = new Uint8Array(new ArrayBuffer(30 + nameBytes.byteLength + data.byteLength));
        const lv = new DataView(local.buffer);
        lv.setUint32(0, 0x04034b50, true);
        lv.setUint16(4, 20, true);
        lv.setUint16(6, 0x0800, true);
        lv.setUint32(14, crc, true);
        lv.setUint32(18, data.byteLength, true);
        lv.setUint32(22, data.byteLength, true);
        lv.setUint16(26, nameBytes.byteLength, true);
        local.set(nameBytes, 30);
        local.set(data, 30 + nameBytes.byteLength);

        const commentBytes = new Uint8Array(20);
        new DataView(commentBytes.buffer).setUint32(0, ZIP64_LOCATOR_SIGNATURE, true);
        const central = new Uint8Array(new ArrayBuffer(46 + nameBytes.byteLength + commentBytes.byteLength));
        const cv = new DataView(central.buffer);
        cv.setUint32(0, 0x02014b50, true);
        cv.setUint16(4, 20, true);
        cv.setUint16(6, 20, true);
        cv.setUint16(8, 0x0800, true);
        cv.setUint32(16, crc, true);
        cv.setUint32(20, data.byteLength, true);
        cv.setUint32(24, data.byteLength, true);
        cv.setUint16(28, nameBytes.byteLength, true);
        cv.setUint16(32, commentBytes.byteLength, true);
        central.set(nameBytes, 46);
        central.set(commentBytes, 46 + nameBytes.byteLength);

        const eocd = new Uint8Array(new ArrayBuffer(22));
        const ev = new DataView(eocd.buffer);
        ev.setUint32(0, 0x06054b50, true);
        ev.setUint16(8, 1, true);
        ev.setUint16(10, 1, true);
        ev.setUint32(12, central.byteLength, true);
        ev.setUint32(16, local.byteLength, true);

        const zip = await readRandomAccessZip(bytesToSource(concatChunks([local, central, eocd])));
        expect(zip.entryOrder).toEqual(['note.txt']);
        expect(new TextDecoder().decode(await zip.readEntryBytes('note.txt'))).toBe('zip32 with 0x07064b50 comment');
    });
});
