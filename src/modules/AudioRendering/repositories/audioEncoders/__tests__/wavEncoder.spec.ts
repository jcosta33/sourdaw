import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { getWavByteLength } from '../getWavByteLength';
import { audioBufferToWav } from '../wavEncoder';

function createMockAudioBuffer(channels: number, length: number, sampleRate: number): AudioBuffer {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return {
        numberOfChannels: channels,
        length,
        sampleRate,
        getChannelData: (ch: number) => data[ch],
    } as unknown as AudioBuffer;
}

/** The RIFF chunks after `WAVE`; `offset` is where each chunk body starts. */
function walkChunks(bytes: Uint8Array) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const chunks: { id: string; size: number; offset: number }[] = [];
    let offset = 12;
    while (offset + 8 <= bytes.length) {
        const size = view.getUint32(offset + 4, true);
        chunks.push({ id: String.fromCharCode(...bytes.subarray(offset, offset + 4)), size, offset: offset + 8 });
        offset += 8 + size + (size % 2);
    }
    return chunks;
}

function dataOffsetOf(view: DataView): number {
    return walkChunks(new Uint8Array(view.buffer)).find(({ id }) => id === 'data')!.offset;
}

describe('audioBufferToWav', () => {
    it('sizes float and padded PCM files using the emitted layout', async () => {
        const buffer = createMockAudioBuffer(1, 3, 48000);
        for (const bitDepth of [16, 24, 32] as const) {
            const bytes = await audioBufferToWav(buffer, bitDepth);
            expect(getWavByteLength(buffer, bitDepth)).toBe(bytes.byteLength);
        }
        expect(getWavByteLength({ length: 134217713, numberOfChannels: 1 }, 32)).toBe(536870910);
        expect(getWavByteLength({ length: 134217714, numberOfChannels: 1 }, 32)).toBe(536870914);
    });
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('should encode a mono 16-bit WAV file with correct headers', async () => {
        const sampleRate = 44100;
        const length = 100;
        const buffer = createMockAudioBuffer(1, length, sampleRate);
        const data = buffer.getChannelData(0);
        data[0] = 1.0;
        data[1] = -1.0;

        const promise = audioBufferToWav(buffer, 16);
        vi.runAllTimers();
        const arrayBuffer = await promise;
        const view = new DataView(arrayBuffer);

        // RIFF header
        expect(String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3))).toBe(
            'RIFF'
        );
        // WAVE header
        expect(String.fromCharCode(view.getUint8(8), view.getUint8(9), view.getUint8(10), view.getUint8(11))).toBe(
            'WAVE'
        );
        // fmt header
        expect(String.fromCharCode(view.getUint8(12), view.getUint8(13), view.getUint8(14), view.getUint8(15))).toBe(
            'fmt '
        );
        // AudioFormat (1 for PCM)
        expect(view.getUint16(20, true)).toBe(1);
        // NumChannels
        expect(view.getUint16(22, true)).toBe(1);
        // SampleRate
        expect(view.getUint32(24, true)).toBe(44100);
        // BitsPerSample
        expect(view.getUint16(34, true)).toBe(16);

        // Data samples (offset is 44 for 16-bit PCM)
        const dataOffset = 44;
        const s1 = view.getInt16(dataOffset, true);
        const s2 = view.getInt16(dataOffset + 2, true);

        // With dither, it might be off by 1
        expect(s1).toBeGreaterThanOrEqual(0x7ffe);
        expect(s1).toBeLessThanOrEqual(0x7fff);
        expect(s2).toBeLessThanOrEqual(-0x7fff);
        expect(s2).toBeGreaterThanOrEqual(-0x8000);
    });

    it('should encode a stereo 32-bit float WAV file', async () => {
        const sampleRate = 48000;
        const length = 10;
        const buffer = createMockAudioBuffer(2, length, sampleRate);
        buffer.getChannelData(0)[0] = 0.5;
        buffer.getChannelData(1)[0] = -0.5;

        const promise = audioBufferToWav(buffer, 32);
        vi.runAllTimers();
        const arrayBuffer = await promise;
        const view = new DataView(arrayBuffer);

        // AudioFormat (3 for IEEE Float)
        expect(view.getUint16(20, true)).toBe(3);
        // BitsPerSample
        expect(view.getUint16(34, true)).toBe(32);

        // Data samples follow the 18-byte fmt chunk and the fact chunk.
        const dataOffset = dataOffsetOf(view);
        expect(view.getFloat32(dataOffset, true)).toBe(0.5);
        expect(view.getFloat32(dataOffset + 4, true)).toBe(-0.5);
    });

    it('writes fmt, fact and data for 32-bit float, with fact holding frames per channel', async () => {
        const buffer = createMockAudioBuffer(2, 7, 48000);

        const promise = audioBufferToWav(buffer, 32);
        vi.runAllTimers();
        const bytes = new Uint8Array(await promise);
        const chunks = walkChunks(bytes);

        expect(chunks.map(({ id }) => id)).toEqual(['fmt ', 'fact', 'data']);
        const fact = chunks[1]!;
        expect(fact.size).toBe(4);
        expect(new DataView(bytes.buffer).getUint32(fact.offset, true)).toBe(7);
        expect(new DataView(bytes.buffer).getUint32(4, true)).toBe(bytes.length - 8);
        expect(chunks[2]!.size).toBe(7 * 8);
    });

    it.each([16, 24] as const)('writes no fact chunk and a 44-byte header for %i-bit PCM', async (bitDepth) => {
        const buffer = createMockAudioBuffer(2, 8, 48000);

        const promise = audioBufferToWav(buffer, bitDepth);
        vi.runAllTimers();
        const chunks = walkChunks(new Uint8Array(await promise));

        expect(chunks.map(({ id }) => id)).toEqual(['fmt ', 'data']);
        expect(chunks[1]!.offset).toBe(44);
    });

    it('sizes an odd 24-bit data chunk with its pad in the RIFF and total lengths', async () => {
        const buffer = createMockAudioBuffer(1, 3, 48000);
        buffer.getChannelData(0).fill(-1);

        const promise = audioBufferToWav(buffer, 24, undefined, { mode: 'none' });
        vi.runAllTimers();
        const bytes = new Uint8Array(await promise);
        const data = walkChunks(bytes).at(-1)!;

        expect(data).toMatchObject({ id: 'data', size: 9, offset: 44 });
        expect(bytes.length).toBe(44 + 9 + 1);
        expect(new DataView(bytes.buffer).getUint32(4, true)).toBe(bytes.length - 8);
    });

    it('streams the pad byte of odd-sized data to the writer', async () => {
        const buffer = createMockAudioBuffer(1, 3, 48000);
        buffer.getChannelData(0).fill(-1);
        const written: number[] = [];

        await audioBufferToWav(
            buffer,
            24,
            undefined,
            { mode: 'none' },
            {
                write: async (bytes) => {
                    written.push(...bytes);
                },
            }
        );
        const collected = new Uint8Array(await audioBufferToWav(buffer, 24, undefined, { mode: 'none' }));

        expect(written).toEqual([...collected]);
        expect(written).toHaveLength(54);
        expect(new DataView(new Uint8Array(written).buffer).getUint32(4, true)).toBe(54 - 8);
    });

    /** A silent source of any length: the declared peak keeps the encoder from reading it. */
    function declaredSource(length: number) {
        return {
            length,
            numberOfChannels: 1,
            sampleRate: 48000,
            samplePeak: 0,
            getChannelData: () => new Float32Array(0),
        };
    }

    // The writer refuses the header, so an admitted file stops before any PCM is read.
    const refusingWriter = { write: () => Promise.reject(new Error('writer reached')) };

    it.each([
        // 58 header bytes + 4 * 1_073_741_812 is over the limit only once `fact` is counted.
        [32, 1_073_741_812],
        // 44 header bytes + 3 * 1_431_655_753 is exactly the limit; the pad byte goes over it.
        [24, 1_431_655_753],
    ] as const)('refuses a %i-bit mono file of %i frames as over RIFF32', async (bitDepth, length) => {
        await expect(
            audioBufferToWav(declaredSource(length), bitDepth, undefined, { mode: 'none' }, refusingWriter)
        ).rejects.toThrow('exceeds RIFF32');
    });

    it('admits the longest 32-bit mono file whose RIFF size still fits', async () => {
        // 58 + 4 * 1_073_741_811 - 8 = 0xffff_fffe.
        await expect(
            audioBufferToWav(declaredSource(1_073_741_811), 32, undefined, { mode: 'none' }, refusingWriter)
        ).rejects.toThrow('writer reached');
    });

    it('should call onProgress during encoding', async () => {
        const sampleRate = 44100;
        const length = 40000; // Larger than yield interval (32768)
        const buffer = createMockAudioBuffer(1, length, sampleRate);
        const onProgress = vi.fn();

        const promise = audioBufferToWav(buffer, 16, onProgress);

        // Wait for first yield
        await vi.runAllTimersAsync();

        expect(onProgress).toHaveBeenCalled();
        const result = await promise;
        expect(result).toBeDefined();
        expect(onProgress).toHaveBeenCalledWith(1);
    });

    it('normalizes down when the mix peak exceeds full scale', async () => {
        // A hot mix (peak 2.0) must be scaled by 1/peak = 0.5 so peaks land at
        // full scale — not hard-clamped to a flat top. Integer depth with dither
        // off reads back exact codes.
        const buffer = createMockAudioBuffer(1, 4, 48000);
        const data = buffer.getChannelData(0);
        data[0] = 2.0;
        data[1] = -1.0;
        data[2] = 0.5;
        data[3] = 0;

        const promise = audioBufferToWav(buffer, 16, undefined, { mode: 'none' });
        vi.runAllTimers();
        const view = new DataView(await promise);

        const dataOffset = dataOffsetOf(view);
        expect(view.getInt16(dataOffset, true)).toBe(32767); // 2.0 * 0.5, top code
        expect(view.getInt16(dataOffset + 2, true)).toBe(-16384); // -1.0 * 0.5
        expect(view.getInt16(dataOffset + 4, true)).toBe(8192); // 0.5 * 0.5
    });

    /** Read the leading float samples of a 32-bit WAV. */
    async function readFloatSamples(buffer: AudioBuffer, count: number) {
        const promise = audioBufferToWav(buffer, 32);
        vi.runAllTimers();
        const view = new DataView(await promise);
        const dataOffset = dataOffsetOf(view);
        return Array.from({ length: count }, (_, index) => view.getFloat32(dataOffset + index * 4, true));
    }

    it('keeps peaks above full scale bit-exactly in 32-bit float', async () => {
        const buffer = createMockAudioBuffer(1, 4, 48000);
        buffer.getChannelData(0).set([2.0, -3.5, 1.0000001, 0.25]);

        expect(await readFloatSamples(buffer, 4)).toEqual([2.0, -3.5, Math.fround(1.0000001), 0.25]);
    });

    it('keeps the finite overs of a hot float mix beside NaN and Infinity samples', async () => {
        const buffer = createMockAudioBuffer(1, 5, 48000);
        buffer.getChannelData(0).set([2.0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1.5]);

        expect(await readFloatSamples(buffer, 5)).toEqual([2.0, 0, 1, -1, -1.5]);
    });

    it('scales a normalized source down to full scale in 32-bit float', async () => {
        const buffer = createMockAudioBuffer(1, 4, 48000);
        buffer.getChannelData(0).set([2.0, -1.0, 0.5, 0]);

        expect(await readFloatSamples(Object.assign(buffer, { normalized: true }), 4)).toEqual([1, -0.5, 0.25, 0]);
    });

    it('leaves sub-full-scale audio at its authored level (no upward normalization)', async () => {
        const buffer = createMockAudioBuffer(1, 3, 48000);
        const data = buffer.getChannelData(0);
        data[0] = 0.5;
        data[1] = -0.25;
        data[2] = 0.75;

        const promise = audioBufferToWav(buffer, 32);
        vi.runAllTimers();
        const view = new DataView(await promise);

        const dataOffset = dataOffsetOf(view);
        expect(view.getFloat32(dataOffset, true)).toBe(0.5);
        expect(view.getFloat32(dataOffset + 4, true)).toBe(-0.25);
        expect(view.getFloat32(dataOffset + 8, true)).toBe(0.75);
    });

    it('does not let an Infinity sample poison the peak scan (gain=0 would zero the export)', async () => {
        // Regression: peak scan seeded with abs>peak let a single ±Infinity
        // sample set peak=Infinity → gain=1/Infinity=0 → whole file silently
        // zeroed. Non-finite samples must be excluded from the scan and
        // degraded per-sample at write time (Infinity → full scale).
        const buffer = createMockAudioBuffer(1, 4, 48000);
        const data = buffer.getChannelData(0);
        data[0] = 0.5;
        data[1] = Number.POSITIVE_INFINITY;
        data[2] = -0.25;
        data[3] = Number.NEGATIVE_INFINITY;

        const promise = audioBufferToWav(buffer, 32);
        vi.runAllTimers();
        const view = new DataView(await promise);

        const dataOffset = dataOffsetOf(view);
        expect(view.getFloat32(dataOffset, true)).toBe(0.5); // finite peak 0.5 ≤ 1 → unchanged
        expect(view.getFloat32(dataOffset + 4, true)).toBe(1); // +Infinity → clamped full scale
        expect(view.getFloat32(dataOffset + 8, true)).toBe(-0.25);
        expect(view.getFloat32(dataOffset + 12, true)).toBe(-1); // -Infinity → clamped full scale
    });

    it('degrades a NaN sample to silence without affecting other samples', async () => {
        const buffer = createMockAudioBuffer(1, 3, 48000);
        const data = buffer.getChannelData(0);
        data[0] = 0.5;
        data[1] = Number.NaN;
        data[2] = -0.75;

        const promise = audioBufferToWav(buffer, 32);
        vi.runAllTimers();
        const view = new DataView(await promise);

        const dataOffset = dataOffsetOf(view);
        expect(view.getFloat32(dataOffset, true)).toBe(0.5);
        expect(view.getFloat32(dataOffset + 4, true)).toBe(0); // NaN → silence
        expect(view.getFloat32(dataOffset + 8, true)).toBe(-0.75);
    });

    it('normalizes by the finite peak when a hot mix also contains an Infinity sample', async () => {
        const buffer = createMockAudioBuffer(1, 3, 48000);
        const data = buffer.getChannelData(0);
        data[0] = 2.0; // finite peak → gain 0.5
        data[1] = Number.POSITIVE_INFINITY;
        data[2] = -1.0;

        const promise = audioBufferToWav(buffer, 16, undefined, { mode: 'none' });
        vi.runAllTimers();
        const view = new DataView(await promise);

        const dataOffset = dataOffsetOf(view);
        expect(view.getInt16(dataOffset, true)).toBe(32767); // 2.0 * 0.5, top code
        expect(view.getInt16(dataOffset + 2, true)).toBe(32767); // Infinity survives gain, clamps
        expect(view.getInt16(dataOffset + 4, true)).toBe(-16384); // -1.0 * 0.5
    });

    it('keeps gain at 1 when the buffer contains no finite sample (no 1/0 or NaN gain)', async () => {
        // With nothing finite the peak scan finds nothing: peak stays 0, gain
        // must stay 1 (never 1/0 = Infinity or NaN), and every sample degrades
        // to its sanitized value.
        const buffer = createMockAudioBuffer(1, 3, 48000);
        const data = buffer.getChannelData(0);
        data[0] = Number.POSITIVE_INFINITY;
        data[1] = Number.NaN;
        data[2] = Number.NEGATIVE_INFINITY;

        const promise = audioBufferToWav(buffer, 32);
        vi.runAllTimers();
        const view = new DataView(await promise);

        const dataOffset = dataOffsetOf(view);
        expect(view.getFloat32(dataOffset, true)).toBe(1); // +Infinity → full scale
        expect(view.getFloat32(dataOffset + 4, true)).toBe(0); // NaN → silence
        expect(view.getFloat32(dataOffset + 8, true)).toBe(-1); // -Infinity → full scale
    });

    it('normalizes globally when the peak sits in a non-first channel', async () => {
        // Pins that the peak scan spans ALL channels and one global gain is
        // applied through the channel-outer interleave loop — per-channel
        // normalization would leave channel 0 unscaled and skew the stereo image.
        const buffer = createMockAudioBuffer(2, 2, 48000);
        buffer.getChannelData(0)[0] = 0.5;
        buffer.getChannelData(0)[1] = -0.25;
        buffer.getChannelData(1)[0] = 2.0; // global peak lives in channel 1
        buffer.getChannelData(1)[1] = 1.0;

        const promise = audioBufferToWav(buffer, 16, undefined, { mode: 'none' });
        vi.runAllTimers();
        const view = new DataView(await promise);

        // Interleaved frames: [ch0[0], ch1[0], ch0[1], ch1[1]], gain = 1/2.
        const dataOffset = dataOffsetOf(view);
        expect(view.getInt16(dataOffset, true)).toBe(8192); // 0.5 * 0.5
        expect(view.getInt16(dataOffset + 2, true)).toBe(32767); // 2.0 * 0.5, top code
        expect(view.getInt16(dataOffset + 4, true)).toBe(-4096); // -0.25 * 0.5
        expect(view.getInt16(dataOffset + 6, true)).toBe(16384); // 1.0 * 0.5
    });
});
