import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
    createIntegratedLoudnessAccumulator,
    measureIntegratedLoudness,
} from '#/utils/audioMetering/measureIntegratedLoudness';
import { measureMaxWindowedLoudness } from '#/utils/audioMetering/measureMaxWindowedLoudness';
import { measureTruePeak } from '#/utils/audioMetering/measureTruePeak';

import { createIncrementalMd5 } from '../../repositories/audioEncoders/createIncrementalMd5';
import { audioBufferToWav } from '../../repositories/audioEncoders/wavEncoder';
import { createWavLoudnessReportAnalyzer } from '../createWavLoudnessReportAnalyzer';

const source = (rate: number, seconds: number, amplitude = 0.1) => {
    const length = Math.round(rate * seconds);
    const samples = Float32Array.from(
        { length },
        (_, frame) => amplitude * Math.sin((2 * Math.PI * 1000 * frame) / rate)
    );
    return { length, sampleRate: rate, numberOfChannels: 1, getChannelData: () => samples };
};

/** Offset of the `data` chunk's first byte, found by walking the chunks. */
function dataOffsetOf(bytes: Uint8Array): number {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 12;
    while (String.fromCharCode(...bytes.subarray(offset, offset + 4)) !== 'data') {
        const size = view.getUint32(offset + 4, true);
        offset += 8 + size + (size % 2);
    }
    return offset + 8;
}

const ascii = (value: string) => new TextEncoder().encode(value);

function join(parts: readonly Uint8Array[]): Uint8Array {
    const joined = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
    let offset = 0;
    for (const part of parts) {
        joined.set(part, offset);
        offset += part.length;
    }
    return joined;
}

function uint32(value: number): Uint8Array {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value, true);
    return bytes;
}

/** One chunk, with the pad byte RIFF puts after an odd-sized body. */
function chunk(id: string, body: Uint8Array): Uint8Array {
    return join([ascii(id), uint32(body.length), body, new Uint8Array(body.length % 2)]);
}

function riff(chunks: readonly Uint8Array[], sizeError = 0): Uint8Array {
    const body = join([ascii('WAVE'), ...chunks]);
    return join([ascii('RIFF'), uint32(body.length + sizeError), body]);
}

/** A copy with one byte replaced; the original stays intact. */
function withByte(bytes: Uint8Array, offset: number, value: number): Uint8Array {
    const copy = bytes.slice();
    copy[offset] = value;
    return copy;
}

function analyse(bytes: Uint8Array, blockSize: number) {
    const analyzer = createWavLoudnessReportAnalyzer(createIncrementalMd5());
    for (let offset = 0; offset < bytes.length; offset += blockSize) {
        analyzer.write(bytes.subarray(offset, offset + blockSize));
    }
    return analyzer.finish();
}

describe('emitted WAV chunk layout', () => {
    async function floatParts() {
        const bytes = new Uint8Array(await audioBufferToWav(source(48000, 0.02), 32, undefined, { mode: 'none' }));
        const view = new DataView(bytes.buffer);
        const fmt = bytes.slice(12, 20 + view.getUint32(16, true));
        const data = chunk('data', bytes.slice(dataOffsetOf(bytes)));
        return { fmt, data, frames: 960 };
    }

    it.each([1, 7, 4096])('skips an unknown odd-sized chunk before data, fed %i bytes at a time', async (size) => {
        const { fmt, data, frames } = await floatParts();
        const bytes = riff([fmt, chunk('junk', new Uint8Array([1, 2, 3])), chunk('fact', uint32(frames)), data]);

        expect(analyse(bytes, size).wav).toMatchObject({
            encoding: 'IEEE_FLOAT',
            frames,
            bytes: bytes.length,
            md5: createHash('md5').update(bytes).digest('hex'),
        });
    });

    it('accepts odd-sized 24-bit data followed by its pad byte, and refuses it without one', async () => {
        const tone = source(48000, 0.02);
        const bytes = new Uint8Array(await audioBufferToWav({ ...tone, length: 959 }, 24, undefined, { mode: 'none' }));
        expect(analyse(bytes, 1).wav).toMatchObject({ frames: 959, bytes: 44 + 959 * 3 + 1 });
        expect(() => analyse(bytes.subarray(0, bytes.length - 1), 4096)).toThrow('Incomplete WAV');
    });

    type Parts = Awaited<ReturnType<typeof floatParts>>;
    const refused: [string, (parts: Parts) => Uint8Array, string][] = [
        ['data before fmt', ({ fmt, data }) => riff([data, fmt]), 'Missing WAV fmt chunk.'],
        ['no fmt', ({ data }) => riff([data]), 'Missing WAV fmt chunk.'],
        ['two fmt chunks', ({ fmt, data }) => riff([fmt, fmt, data]), 'Duplicate WAV fmt chunk.'],
        // Offsets are into the whole `fmt ` chunk: an 8-byte chunk header, then the body.
        [
            'a float fmt with a nonzero extension size',
            ({ fmt, data }) => riff([withByte(fmt, 24, 2), data]),
            'Malformed WAV extension.',
        ],
        ['a wrong blockAlign', ({ fmt, data }) => riff([withByte(fmt, 20, 8), data]), 'Unsupported WAV report shape.'],
        ['a wrong byteRate', ({ fmt, data }) => riff([withByte(fmt, 16, 1), data]), 'Unsupported WAV report shape.'],
        [
            'a fact chunk that disagrees with data',
            ({ fmt, data, frames }) => riff([fmt, chunk('fact', uint32(frames + 1)), data]),
            'WAV fact chunk disagrees with its data.',
        ],
        [
            'two fact chunks',
            ({ fmt, data, frames }) => riff([fmt, chunk('fact', uint32(frames)), chunk('fact', uint32(frames)), data]),
            'Malformed WAV fact chunk.',
        ],
        [
            'a fact chunk that is not 4 bytes',
            ({ fmt, data, frames }) => riff([fmt, chunk('fact', join([uint32(frames), uint32(0)])), data]),
            'Malformed WAV fact chunk.',
        ],
        ['a RIFF size mismatch', ({ fmt, data }) => riff([fmt, data], 2), 'Invalid WAV data length.'],
        [
            'bytes after data',
            ({ fmt, data }) => join([riff([fmt, data]), new Uint8Array(1)]),
            'WAV carries trailing bytes.',
        ],
        ['a truncated file', ({ fmt, data }) => riff([fmt, data]).slice(0, -1), 'Incomplete WAV'],
        ['a file without data', ({ fmt }) => riff([fmt]), 'Incomplete WAV'],
        [
            'a file that is not RIFF',
            ({ fmt, data }) => join([ascii('FORM'), riff([fmt, data]).slice(4)]),
            'Malformed WAV report input.',
        ],
    ];

    it.each(refused)('refuses %s', async (_case, build, message) => {
        const bytes = build(await floatParts());
        expect(() => analyse(bytes, 1)).toThrow(message);
        expect(() => analyse(bytes, 4096)).toThrow(message);
    });
});

describe('emitted WAV loudness analysis', () => {
    it('reports the intersample peak of a streamed float WAV above its sample peak', async () => {
        const sampleRate = 48000;
        const length = sampleRate / 10;
        const fadeFrames = sampleRate / 100;
        const samples = Float32Array.from({ length }, (_, frame) => {
            const envelope = Math.min(1, frame / fadeFrames, (length - 1 - frame) / fadeFrames);
            return 1.41 * envelope * Math.sin((Math.PI * frame) / 2 + Math.PI / 4);
        });
        const bytes = new Uint8Array(
            await audioBufferToWav(
                { length, sampleRate, numberOfChannels: 1, getChannelData: () => samples },
                32,
                undefined,
                { mode: 'none' }
            )
        );

        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const dataOffset = dataOffsetOf(bytes);
        let samplePeak = 0;
        for (let frame = 0; frame < length; frame++) {
            samplePeak = Math.max(samplePeak, Math.abs(view.getFloat32(dataOffset + frame * 4, true)));
        }
        expect(samplePeak).toBeCloseTo(1.41 / Math.sqrt(2), 5);

        const first = createWavLoudnessReportAnalyzer(createIncrementalMd5());
        for (let offset = 0; offset < bytes.length; offset += 257) {
            first.write(bytes.subarray(offset, offset + 257));
        }
        const second = createWavLoudnessReportAnalyzer(createIncrementalMd5(), first.finish().relativeGatePower);
        for (let offset = 0; offset < bytes.length; offset += 113) {
            second.write(bytes.subarray(offset, offset + 113));
        }
        const report = second.finish();
        if (!('value' in report.truePeak)) {
            throw new Error('Expected a true-peak reading.');
        }
        expect(report.truePeak.unit).toBe('dBTP');
        expect(report.truePeak.value).toBeGreaterThanOrEqual(2.6);
        expect(report.truePeak.value).toBeLessThanOrEqual(3.2);
    });

    const shapes: { rate: number; channels: 1 | 2 }[] = [
        { rate: 44100, channels: 1 },
        { rate: 48000, channels: 2 },
        { rate: 88200, channels: 1 },
        { rate: 96000, channels: 2 },
    ];
    it.each(shapes)('accepts actual $rate Hz $channels-channel emitted WAV', async ({ rate, channels }) => {
        const tone = source(rate, 0.41);
        const bytes = new Uint8Array(
            await audioBufferToWav({ ...tone, numberOfChannels: channels }, 24, undefined, { mode: 'none' })
        );
        const first = createWavLoudnessReportAnalyzer(createIncrementalMd5());
        first.write(bytes);
        const second = createWavLoudnessReportAnalyzer(createIncrementalMd5(), first.finish().relativeGatePower);
        second.write(bytes);
        expect(second.finish().wav).toMatchObject({ sampleRate: rate, channels, frames: tone.length });
    });
    const depths: readonly (16 | 24 | 32)[] = [16, 24, 32];
    it.each(depths)('parses every header and sample partition for %i-bit actual output', async (depth) => {
        const bytes = new Uint8Array(await audioBufferToWav(source(48000, 0.41), depth, undefined, { mode: 'none' }));
        const first = createWavLoudnessReportAnalyzer(createIncrementalMd5());
        for (let offset = 0; offset < bytes.length; offset++) {
            first.write(bytes.subarray(offset, offset + 1));
        }
        const threshold = first.finish();
        const second = createWavLoudnessReportAnalyzer(createIncrementalMd5(), threshold.relativeGatePower);
        for (let offset = 0; offset < bytes.length; offset += 17) {
            second.write(bytes.subarray(offset, offset + 17));
        }
        const result = second.finish();
        expect(result.wav).toEqual(threshold.wav);
        expect(result.wav).toMatchObject({
            sampleRate: 48000,
            channels: 1,
            bitDepth: depth,
            frames: 19680,
            bytes: bytes.length,
            md5: createHash('md5').update(bytes).digest('hex'),
        });
        expect(result.integrated).toHaveProperty('value');
        expect(result.maxMomentary).toHaveProperty('value');
        expect(result.maxShortTerm).toEqual({ unavailable: 'short-window', unit: 'LUFS' });
        expect(result.truePeak).toHaveProperty('value');
    });

    it('refuses malformed, truncated and nonfinite actual WAV bytes', async () => {
        const bytes = new Uint8Array(await audioBufferToWav(source(44100, 0.02), 32, undefined, { mode: 'none' }));
        const malformed = bytes.slice();
        malformed[0] = 0;
        expect(() => createWavLoudnessReportAnalyzer(createIncrementalMd5()).write(malformed)).toThrow('Malformed WAV');
        const truncated = createWavLoudnessReportAnalyzer(createIncrementalMd5());
        truncated.write(bytes.subarray(0, bytes.length - 1));
        expect(() => truncated.finish()).toThrow('Incomplete WAV');
        const nonfinite = bytes.slice();
        new DataView(nonfinite.buffer).setFloat32(dataOffsetOf(nonfinite), Number.NaN, true);
        let nonfiniteError: unknown;
        try {
            createWavLoudnessReportAnalyzer(createIncrementalMd5()).write(nonfinite);
        } catch (error) {
            nonfiniteError = error;
        }
        expect(nonfiniteError).toBeInstanceOf(TypeError);
        expect(nonfiniteError).toHaveProperty('message', 'WAV report input has nonfinite audio.');
    });

    it('distinguishes empty, short and silent meters without numeric zero claims', async () => {
        for (const length of [0, 100, 48000]) {
            const samples = new Float32Array(length);
            const bytes = new Uint8Array(
                await audioBufferToWav(
                    { length, sampleRate: 48000, numberOfChannels: 1, getChannelData: () => samples },
                    16,
                    undefined,
                    { mode: 'none' }
                )
            );
            const first = createWavLoudnessReportAnalyzer(createIncrementalMd5());
            first.write(bytes);
            const second = createWavLoudnessReportAnalyzer(createIncrementalMd5(), first.finish().relativeGatePower);
            second.write(bytes);
            const result = second.finish();
            expect(result.integrated).toHaveProperty('unavailable');
            expect(result.maxMomentary).toHaveProperty('unavailable');
            expect(result.maxShortTerm).toHaveProperty('unavailable');
            expect(result.truePeak).toHaveProperty('unavailable');
        }
    });

    it('matches independent decoded float samples above full scale, including the true-peak tail', async () => {
        const pcm = source(96000, 3.2, 1.4);
        const bytes = new Uint8Array(await audioBufferToWav(pcm, 32, undefined, { mode: 'none' }));
        const decoded = new Float32Array(pcm.length);
        const view = new DataView(bytes.buffer);
        const dataOffset = dataOffsetOf(bytes);
        for (let frame = 0; frame < decoded.length; frame++) {
            decoded[frame] = view.getFloat32(dataOffset + frame * 4, true);
        }
        const first = createWavLoudnessReportAnalyzer(createIncrementalMd5());
        first.write(bytes);
        const second = createWavLoudnessReportAnalyzer(createIncrementalMd5(), first.finish().relativeGatePower);
        second.write(bytes);
        const result = second.finish();
        const expectedI = measureIntegratedLoudness({ channels: [decoded], length: decoded.length, sampleRate: 96000 });
        const expectedPeak = 20 * Math.log10(measureTruePeak({ channels: [decoded], length: decoded.length }));
        expect(result.integrated).toEqual({ value: expectedI, unit: 'LUFS' });
        expect(result.truePeak).toEqual({ value: expectedPeak, unit: 'dBTP' });
        if (!('value' in result.maxMomentary) || !('value' in result.maxShortTerm)) {
            throw new Error('Expected full-length window readings.');
        }
        expect(result.maxMomentary.value).toBeCloseTo(
            measureMaxWindowedLoudness({
                channels: [decoded],
                length: decoded.length,
                sampleRate: 96000,
                windowSeconds: 0.4,
            })!,
            5
        );
        expect(result.maxShortTerm.value).toBeCloseTo(
            measureMaxWindowedLoudness({
                channels: [decoded],
                length: decoded.length,
                sampleRate: 96000,
                windowSeconds: 3,
            })!,
            5
        );
        // The 1.4-amplitude tone keeps its overs in the file.
        expect(Math.max(...decoded.subarray(0, 100))).toBeCloseTo(1.4, 6);
    });

    it('carries the first pass relative gate so a passage over 10 LU quieter leaves the integrated value', async () => {
        const rate = 48000;
        // One second near -20 dBFS, then one second near -50 dBFS: above the absolute gate, below the relative one.
        const samples = Float32Array.from({ length: 2 * rate }, (_, frame) => {
            const amplitude = frame < rate ? 0.1 : 0.003;
            return amplitude * Math.sin((2 * Math.PI * 1000 * frame) / rate);
        });
        const bytes = new Uint8Array(
            await audioBufferToWav(
                { length: samples.length, sampleRate: rate, numberOfChannels: 1, getChannelData: () => samples },
                24,
                undefined,
                { mode: 'none' }
            )
        );
        const decoded = new Float32Array(samples.length);
        for (let frame = 0; frame < decoded.length; frame++) {
            const offset = 44 + frame * 3;
            const raw = bytes[offset]! + bytes[offset + 1]! * 256 + bytes[offset + 2]! * 65536;
            decoded[frame] = (raw >= 8388608 ? raw - 16777216 : raw) / 8388608;
        }
        const absoluteOnly = createIntegratedLoudnessAccumulator({ numberOfChannels: 1, sampleRate: rate });
        absoluteOnly.push([decoded]);
        const ungatedRelative = absoluteOnly.integratedLufs();

        const first = createWavLoudnessReportAnalyzer(createIncrementalMd5());
        first.write(bytes);
        const second = createWavLoudnessReportAnalyzer(createIncrementalMd5(), first.finish().relativeGatePower);
        second.write(bytes);
        const { integrated } = second.finish();

        const expected = measureIntegratedLoudness({ channels: [decoded], length: decoded.length, sampleRate: rate });
        if (expected === null || ungatedRelative === null || !('value' in integrated)) {
            throw new Error('Expected gated integrated readings.');
        }
        expect(integrated.value).toBeCloseTo(expected, 5);
        expect(Math.abs(integrated.value - ungatedRelative)).toBeGreaterThan(1);
    });

    it('sign-extends emitted 24-bit negative boundaries and matches negative-only decoded meters', async () => {
        const rate = 48000;
        const samples = Float32Array.from(
            { length: rate },
            (_, frame) => -0.35 + 0.1 * Math.sin((2 * Math.PI * 1000 * frame) / rate)
        );
        samples[0] = -1;
        samples[1] = -1 / 8388608;
        const bytes = new Uint8Array(
            await audioBufferToWav(
                { length: samples.length, sampleRate: rate, numberOfChannels: 1, getChannelData: () => samples },
                24,
                undefined,
                { mode: 'none' }
            )
        );
        expect([...bytes.subarray(44, 50)]).toEqual([0, 0, 128, 255, 255, 255]);

        const decoded = new Float32Array(samples.length);
        for (let frame = 0; frame < decoded.length; frame++) {
            const offset = 44 + frame * 3;
            const raw = bytes[offset]! + bytes[offset + 1]! * 256 + bytes[offset + 2]! * 65536;
            decoded[frame] = (raw >= 8388608 ? raw - 16777216 : raw) / 8388608;
        }
        expect(decoded[0]).toBe(-1);
        expect(decoded[1]).toBe(-1 / 8388608);
        expect(decoded.every((value) => value <= 0)).toBe(true);

        const first = createWavLoudnessReportAnalyzer(createIncrementalMd5());
        first.write(bytes);
        const second = createWavLoudnessReportAnalyzer(createIncrementalMd5(), first.finish().relativeGatePower);
        second.write(bytes);
        const report = second.finish();
        if (!('value' in report.integrated) || !('value' in report.maxMomentary) || !('value' in report.truePeak)) {
            throw new Error('Expected negative-only emitted WAV meters.');
        }
        expect(report.integrated.value).toBeCloseTo(
            measureIntegratedLoudness({ channels: [decoded], length: decoded.length, sampleRate: rate })!,
            5
        );
        expect(report.maxMomentary.value).toBeCloseTo(
            measureMaxWindowedLoudness({
                channels: [decoded],
                length: decoded.length,
                sampleRate: rate,
                windowSeconds: 0.4,
            })!,
            5
        );
        expect(report.truePeak.value).toBeCloseTo(
            20 * Math.log10(measureTruePeak({ channels: [decoded], length: decoded.length })),
            5
        );
    });
});
