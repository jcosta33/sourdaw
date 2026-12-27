import { inflateSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { encodePng } from '../listening/encodePng.ts';
import { readWav, writeWav } from '../listening/readWav.ts';
import { renderSpectrogramPng } from '../listening/renderImages.ts';
import {
    chooseHop,
    colorAt,
    computeSpectrogram,
    renderDifference,
    renderSpectrogram,
    type Spectrogram,
} from '../listening/spectrogram.ts';

import { noise, SAMPLE_RATE, sine } from './helpers/listenSignals.ts';

/** Bitwise CRC-32, deliberately independent of the encoder's table implementation. */
function referenceCrc32(bytes: Uint8Array): number {
    let crc = 0xffffffff;
    for (const byte of bytes) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) {
            crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
        }
    }
    return (crc ^ 0xffffffff) >>> 0;
}

type DecodedPng = {
    width: number;
    height: number;
    pixels: Uint8Array;
    chunkTypes: string[];
    /** IHDR bit depth, colour type, compression, filter and interlace bytes. */
    headerTail: number[];
};

function decodePng(png: Uint8Array): DecodedPng {
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    expect(Array.from(png.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const chunkTypes: string[] = [];
    const idat: Uint8Array[] = [];
    let width = 0;
    let height = 0;
    let headerTail: number[] = [];
    for (let position = 8; position < png.length;) {
        const length = view.getUint32(position);
        const type = String.fromCharCode(...png.subarray(position + 4, position + 8));
        const body = png.subarray(position + 8, position + 8 + length);
        expect(view.getUint32(position + 8 + length)).toBe(
            referenceCrc32(png.subarray(position + 4, position + 8 + length))
        );
        chunkTypes.push(type);
        if (type === 'IHDR') {
            width = view.getUint32(position + 8);
            height = view.getUint32(position + 12);
            headerTail = Array.from(body.subarray(8));
        }
        if (type === 'IDAT') {
            idat.push(body);
        }
        position += 12 + length;
    }
    const raw = inflateSync(Buffer.concat(idat));
    expect(raw.length).toBe(height * (1 + width * 3));
    const pixels = new Uint8Array(width * height * 3);
    for (let row = 0; row < height; row++) {
        expect(raw[row * (1 + width * 3)]).toBe(0);
        pixels.set(raw.subarray(row * (1 + width * 3) + 1, (row + 1) * (1 + width * 3)), row * width * 3);
    }
    return { width, height, pixels, chunkTypes, headerTail };
}

describe('WAV reader', () => {
    const left = Float32Array.from([0, 0.5, -0.25, 0.999, -1, 0.123456]);
    const right = Float32Array.from([0.1, -0.5, 0.25, -0.75, 0.3, -0.0001]);

    it('round trips float32 exactly', () => {
        const wav = readWav(writeWav({ sampleRate: 44100, channels: [left, right], format: 'float32' }));

        expect(wav.sampleRate).toBe(44100);
        expect(wav.length).toBe(6);
        expect(Array.from(wav.channels[0]!)).toEqual(Array.from(left));
        expect(Array.from(wav.channels[1]!)).toEqual(Array.from(right));
    });

    it.each([
        ['pcm16', 1 / 32768],
        ['pcm24', 1 / 8388608],
    ] as const)('round trips %s within one quantisation step', (format, step) => {
        const wav = readWav(writeWav({ sampleRate: SAMPLE_RATE, channels: [left, right], format }));

        for (const [index, value] of left.entries()) {
            expect(Math.abs(wav.channels[0]![index]! - value)).toBeLessThanOrEqual(step);
        }
        for (const [index, value] of right.entries()) {
            expect(Math.abs(wav.channels[1]![index]! - value)).toBeLessThanOrEqual(step);
        }
    });

    it('reads WAVE_FORMAT_EXTENSIBLE headers and skips odd-sized unknown chunks', () => {
        const bytes = writeWav({
            sampleRate: SAMPLE_RATE,
            channels: [left, right, left],
            format: 'float32',
            extensible: true,
            extraChunks: [{ id: 'LIST', data: Uint8Array.of(1, 2, 3) }],
        });

        const wav = readWav(bytes);

        expect(wav.channels).toHaveLength(3);
        expect(Array.from(wav.channels[1]!)).toEqual(Array.from(right));
    });

    it('refuses what it cannot read with an explicit message', () => {
        const valid = writeWav({ sampleRate: SAMPLE_RATE, channels: [left], format: 'pcm16' });
        const eightBit = Uint8Array.from(valid);
        eightBit[34] = 8;

        expect(() => readWav(Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12))).toThrow(/Not a RIFF\/WAVE/);
        expect(() => readWav(eightBit)).toThrow(/Unsupported WAV encoding/);
        expect(() => readWav(valid.subarray(0, valid.length - 4))).toThrow(/extends beyond/);
    });
});

describe('PNG encoder', () => {
    it('writes valid chunks with correct CRCs and unfiltered rows', () => {
        const rgb = Uint8Array.from({ length: 5 * 3 * 3 }, (_, index) => (index * 37) % 256);

        const decoded = decodePng(encodePng(5, 3, rgb));

        expect(decoded).toMatchObject({
            width: 5,
            height: 3,
            chunkTypes: ['IHDR', 'IDAT', 'IEND'],
            headerTail: [8, 2, 0, 0, 0],
        });
        expect(Array.from(decoded.pixels)).toEqual(Array.from(rgb));
    });

    it('rejects pixel data of the wrong size', () => {
        expect(() => encodePng(2, 2, new Uint8Array(5))).toThrow(/must be 2x2x3/);
    });
});

describe('spectrogram', () => {
    it('limits the image to 1600 columns with a hop of at least 256', () => {
        expect(chooseHop(144000)).toBe(256);
        expect(chooseHop(48000 * 60)).toBeGreaterThan(256);
        const longColumns = Math.floor((48000 * 60 - 2048) / chooseHop(48000 * 60)) + 1;
        expect(longColumns).toBeLessThanOrEqual(1600);
    });

    it('puts a 1 kHz sine on the logarithmic row for 1 kHz at about -6 dBFS', () => {
        const tone = sine(3, 1000, 0.5);

        const spectrogram = computeSpectrogram(tone, SAMPLE_RATE, chooseHop(tone.length));
        const column = Math.floor(spectrogram.width / 2);
        const levels = Array.from(
            { length: spectrogram.height },
            (_, row) => spectrogram.db[row * spectrogram.width + column]!
        );
        const brightestRow = levels.indexOf(Math.max(...levels));
        const expectedRow = Math.round(399 * (1 - Math.log(1000 / 20) / Math.log(24000 / 20)));

        expect(Math.abs(brightestRow - expectedRow)).toBeLessThanOrEqual(3);
        expect(levels[brightestRow]).toBeGreaterThan(-9);
        expect(levels[brightestRow]).toBeLessThan(-5);
        expect(levels[Math.round(399 * (1 - Math.log(8000 / 20) / Math.log(24000 / 20)))]).toBeLessThan(-80);
    });

    it('encodes a decodable PNG of the expected size for a capture', () => {
        const tone = noise(1, 0.3, 2);

        const decoded = decodePng(
            renderSpectrogramPng({ sampleRate: SAMPLE_RATE, channels: [tone], length: tone.length })
        );

        expect(decoded.height).toBe(400);
        expect(decoded.width).toBe(Math.floor((tone.length - 2048) / 256) + 1);
    });

    it('colours a difference by its size, 0 dB dark and 30 dB bright', () => {
        const base: Spectrogram = { width: 2, height: 1, hop: 256, db: Float32Array.of(-40, -40) };
        const shifted: Spectrogram = { ...base, db: Float32Array.of(-40, -25) };

        const image = renderDifference(shifted, base);

        expect(Array.from(image.subarray(0, 3))).toEqual(colorAt(0));
        expect(Array.from(image.subarray(3, 6))).toEqual(colorAt(0.5));
        expect(colorAt(1)).not.toEqual(colorAt(0));
        expect(Array.from(renderSpectrogram({ ...base, db: Float32Array.of(-120, 0) }))).toEqual([
            ...colorAt(0),
            ...colorAt(1),
        ]);
    });
});
