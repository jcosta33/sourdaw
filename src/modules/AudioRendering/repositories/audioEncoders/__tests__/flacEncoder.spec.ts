import { createHash } from 'node:crypto';

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { EXPORT_SAMPLE_RATES } from '../../../models/ExportSettings';
import { audioBufferToFlac } from '../flacEncoder';

/** RFC 9639 section 9.1.2: sample-rate codes with a fixed meaning. */
const RFC_TABLE_RATES = [
    { code: 1, hz: 88200 },
    { code: 2, hz: 176400 },
    { code: 3, hz: 192000 },
    { code: 4, hz: 8000 },
    { code: 5, hz: 16000 },
    { code: 6, hz: 22050 },
    { code: 7, hz: 24000 },
    { code: 8, hz: 32000 },
    { code: 9, hz: 44100 },
    { code: 10, hz: 48000 },
    { code: 11, hz: 96000 },
];

const STREAM_HEADER_BYTES = 42;

function crcOf(bytes: Uint8Array, width: 8 | 16, polynomial: number): number {
    const top = 2 ** (width - 1);
    const mask = 2 ** width - 1;
    let crc = 0;
    for (const byte of bytes) {
        crc ^= byte << (width - 8);
        for (let bit = 0; bit < 8; bit++) {
            const carry = (crc & top) !== 0;
            crc = (crc << 1) & mask;
            if (carry) {
                crc ^= polynomial;
            }
        }
    }
    return crc;
}

function readBigEndian(bytes: Uint8Array, start: number, count: number): number {
    let value = 0;
    for (const byte of bytes.subarray(start, start + count)) {
        value = value * 256 + byte;
    }
    return value;
}

function readStreamInfo(bytes: Uint8Array) {
    return {
        sampleRate: readBigEndian(bytes, 18, 3) >> 4,
        channels: ((bytes[20]! >> 1) & 0x7) + 1,
        bitsPerSample: (((bytes[20]! & 0x1) << 4) | (bytes[21]! >> 4)) + 1,
        totalSamples: (bytes[21]! & 0xf) * 2 ** 32 + readBigEndian(bytes, 22, 4),
        md5: Array.from(bytes.subarray(26, STREAM_HEADER_BYTES)),
    };
}

function rateFieldLength(rateCode: number): number {
    if (rateCode === 12) {
        return 1;
    }
    if (rateCode === 13 || rateCode === 14) {
        return 2;
    }
    return 0;
}

/** The rate the frame header itself states; code 0 states none. */
function headerSampleRate(rateCode: number, rateField: Uint8Array): number | undefined {
    const value = readBigEndian(rateField, 0, rateField.length);
    if (rateCode === 12) {
        return value * 1000;
    }
    if (rateCode === 13) {
        return value;
    }
    if (rateCode === 14) {
        return value * 10;
    }
    return RFC_TABLE_RATES.find((entry) => entry.code === rateCode)?.hz;
}

/** Returns null unless a whole header with this frame number and a valid CRC-8 starts at `offset`. */
function readFrameHeader(bytes: Uint8Array, offset: number, frameNumber: number) {
    if (bytes[offset] !== 0xff || bytes[offset + 1] !== 0xf8) {
        return null;
    }
    const blockSizeCode = bytes[offset + 2]! >> 4;
    const rateCode = bytes[offset + 2]! & 0xf;
    let cursor = offset + 4;

    const first = bytes[cursor++]!;
    let continuationBytes = 0;
    while ((first & (0x80 >> continuationBytes)) !== 0) {
        continuationBytes++;
    }
    let codedNumber = first & (0x7f >> continuationBytes);
    for (let index = 1; index < continuationBytes; index++) {
        codedNumber = codedNumber * 64 + (bytes[cursor++]! & 0x3f);
    }

    let blockSize = 4096;
    if (blockSizeCode === 6) {
        blockSize = bytes[cursor]! + 1;
        cursor += 1;
    } else if (blockSizeCode === 7) {
        blockSize = readBigEndian(bytes, cursor, 2) + 1;
        cursor += 2;
    } else if (blockSizeCode !== 12) {
        return null;
    }

    const rateField = bytes.subarray(cursor, cursor + rateFieldLength(rateCode));
    cursor += rateField.length;
    if (codedNumber !== frameNumber || crcOf(bytes.subarray(offset, cursor), 8, 0x07) !== bytes[cursor]) {
        return null;
    }
    return {
        blockSize,
        blockSizeCode,
        rateCode,
        rateField: Array.from(rateField),
        sampleRate: headerSampleRate(rateCode, rateField),
        channels: (bytes[offset + 3]! >> 4) + 1,
        bitsPerSample: { 4: 16, 6: 24 }[(bytes[offset + 3]! >> 1) & 0x7],
        length: cursor + 1 - offset,
    };
}

function hasValidFrameCrc(frame: Uint8Array): boolean {
    return crcOf(frame.subarray(0, -2), 16, 0x8005) === readBigEndian(frame, frame.length - 2, 2);
}

/** Walks the frames to the last byte of the file, throwing on any bad header or CRC. */
function readFrames(bytes: Uint8Array) {
    const frames = [];
    let offset = STREAM_HEADER_BYTES;
    while (offset < bytes.length) {
        const header = readFrameHeader(bytes, offset, frames.length);
        if (header === null) {
            throw new Error(`No valid frame header at byte ${offset}.`);
        }
        let end = offset + header.length;
        while (
            end < bytes.length &&
            !(readFrameHeader(bytes, end, frames.length + 1) && hasValidFrameCrc(bytes.subarray(offset, end)))
        ) {
            end++;
        }
        if (!hasValidFrameCrc(bytes.subarray(offset, end))) {
            throw new Error(`Bad CRC-16 in the frame at byte ${offset}.`);
        }
        frames.push(header);
        offset = end;
    }
    return frames;
}

function createSignalBuffer(channels: number, length: number, sampleRate: number): AudioBuffer {
    const buffer = createMockAudioBuffer(channels, length, sampleRate);
    for (let channel = 0; channel < channels; channel++) {
        const data = buffer.getChannelData(channel);
        for (let index = 0; index < length; index++) {
            data[index] = 0.5 * Math.sin((index + 1) * (0.01 + channel * 0.003)) + ((index * 37) % 101) / 1000;
        }
    }
    return buffer;
}

function createMockAudioBuffer(channels: number, length: number, sampleRate: number): AudioBuffer {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return {
        numberOfChannels: channels,
        length,
        sampleRate,
        getChannelData: (ch: number) => data[ch],
    } as unknown as AudioBuffer;
}

describe('flacEncoder', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('should encode a mono AudioBuffer to FLAC', async () => {
        const sampleRate = 44100;
        const length = 100;
        const buffer = createMockAudioBuffer(1, length, sampleRate);
        const data = buffer.getChannelData(0);
        data[0] = 1.0;
        data[1] = -1.0;

        const promise = audioBufferToFlac(buffer);
        vi.runAllTimers();
        const arrayBuffer = await promise;
        const view = new DataView(arrayBuffer.buffer);

        // fLaC signature
        expect(String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3))).toBe(
            'fLaC'
        );

        // STREAMINFO block type should be 0 (with last-metadata-block flag = 0x80)
        expect(view.getUint8(4)).toBe(0x80);

        // Fixed-block STREAMINFO excludes the final short frame from its nominal size.
        expect(view.getUint16(8, false)).toBe(4096);
        expect(view.getUint16(10, false)).toBe(4096);
    });

    it('should encode a stereo AudioBuffer to FLAC', async () => {
        const sampleRate = 48000;
        const length = 10;
        const buffer = createMockAudioBuffer(2, length, sampleRate);

        const promise = audioBufferToFlac(buffer);
        vi.runAllTimers();
        const arrayBuffer = await promise;
        const view = new DataView(arrayBuffer.buffer);

        // fLaC signature
        expect(String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3))).toBe(
            'fLaC'
        );
    });

    it('should call onProgress during encoding', async () => {
        const sampleRate = 44100;
        const length = 4096 * 20; // Enough to trigger yield (yields every 16 frames of 4096 samples)
        const buffer = createMockAudioBuffer(1, length, sampleRate);
        const onProgress = vi.fn();

        const promise = audioBufferToFlac(buffer, 16, onProgress);

        // Wait for first yield
        await vi.runAllTimersAsync();

        expect(onProgress).toHaveBeenCalled();
        const result = await promise;
        expect(result).toBeDefined();
        expect(onProgress).toHaveBeenCalledWith(1); // Final call
    });

    const exportShapes = EXPORT_SAMPLE_RATES.flatMap((sampleRate) =>
        ([16, 24] as const).flatMap((bitDepth) =>
            [1, 2].flatMap((channels) =>
                // The two tails take the 8-bit and the 16-bit explicit block-size forms.
                [100, 1000].map((tail) => ({ sampleRate, bitDepth, channels, tail }))
            )
        )
    );

    it.each(exportShapes)(
        'states $sampleRate Hz in every frame at $bitDepth bits, $channels channel(s), tail $tail',
        async ({ sampleRate, bitDepth, channels, tail }) => {
            const length = 4096 + tail;

            const bytes = await audioBufferToFlac(createSignalBuffer(channels, length, sampleRate), bitDepth);

            const streamInfo = readStreamInfo(bytes);
            const frames = readFrames(bytes);
            const rfcCode = RFC_TABLE_RATES.find((entry) => entry.hz === sampleRate)?.code;
            expect(frames.map((frame) => frame.rateCode)).toEqual([rfcCode, rfcCode]);
            expect(frames.map((frame) => frame.sampleRate)).toEqual([streamInfo.sampleRate, streamInfo.sampleRate]);
            expect(streamInfo).toMatchObject({
                sampleRate,
                channels,
                bitsPerSample: bitDepth,
                totalSamples: length,
            });
            for (const frame of frames) {
                expect(frame).toMatchObject({ channels, bitsPerSample: bitDepth });
            }
            expect(frames.map((frame) => frame.blockSize)).toEqual([4096, tail]);
        }
    );

    it.each(RFC_TABLE_RATES)('writes rate code $code for $hz Hz', async ({ code, hz }) => {
        const bytes = await audioBufferToFlac(createSignalBuffer(1, 10, hz));

        expect(readFrames(bytes)).toMatchObject([{ rateCode: code, rateField: [], sampleRate: hz }]);
    });

    it.each([
        { hz: 12000, rateCode: 12, rateField: [12], stated: 12000 },
        { hz: 255000, rateCode: 12, rateField: [255], stated: 255000 },
        { hz: 11025, rateCode: 13, rateField: [0x2b, 0x11], stated: 11025 },
        { hz: 65535, rateCode: 13, rateField: [0xff, 0xff], stated: 65535 },
        { hz: 176390, rateCode: 14, rateField: [0x44, 0xe7], stated: 176390 },
        { hz: 256000, rateCode: 14, rateField: [0x64, 0x00], stated: 256000 },
        { hz: 655350, rateCode: 14, rateField: [0xff, 0xff], stated: 655350 },
        { hz: 65537, rateCode: 0, rateField: [], stated: undefined },
    ])('writes rate code $rateCode for $hz Hz after the block size', async ({ hz, rateCode, rateField, stated }) => {
        for (const tail of [100, 1000]) {
            const bytes = await audioBufferToFlac(createSignalBuffer(2, 4096 + tail, hz), 24);

            expect(readStreamInfo(bytes).sampleRate).toBe(hz);
            expect(readFrames(bytes)).toMatchObject([
                { blockSize: 4096, rateCode, rateField, sampleRate: stated },
                { blockSize: tail, rateCode, rateField, sampleRate: stated },
            ]);
        }
    });

    it.each([16, 24] as const)('stores the MD5 of the interleaved %i-bit PCM', async (bitDepth) => {
        const length = 5000;
        const fullScale = 2 ** (bitDepth - 1);
        const bytesPerSample = bitDepth / 8;
        const buffer = createMockAudioBuffer(2, length, 48000);
        const pcm = Buffer.alloc(length * 2 * bytesPerSample);
        let offset = 0;
        for (let index = 0; index < length; index++) {
            for (let channel = 0; channel < 2; channel++) {
                const code = ((index * 7919 + channel * 104729) % (2 * fullScale)) - fullScale;
                buffer.getChannelData(channel)[index] = code / fullScale;
                offset = pcm.writeIntLE(code, offset, bytesPerSample);
            }
        }

        const bytes = await audioBufferToFlac(buffer, bitDepth, undefined, { mode: 'none' });

        expect(readStreamInfo(bytes).md5).toEqual(Array.from(createHash('md5').update(pcm).digest()));
    });
});
