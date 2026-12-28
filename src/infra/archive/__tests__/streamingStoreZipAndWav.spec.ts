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
});
