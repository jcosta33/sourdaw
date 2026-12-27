import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readRecordingPcm } from '../readRecordingPcm';
import { recordingTempFilesBeingRead } from '../recordingSession';

const TAG_RIFF = 0x52494646;
const TAG_WAVE = 0x57415645;
const TAG_FMT = 0x666d7420;
const TAG_FACT = 0x66616374;
const TAG_DATA = 0x64617461;
const TAG_JUNK = 0x4a554e4b;

function u32le(value: number): Uint8Array {
    const out = new Uint8Array(4);
    new DataView(out.buffer).setUint32(0, value, true);
    return out;
}

function tag(value: number): Uint8Array {
    const out = new Uint8Array(4);
    new DataView(out.buffer).setUint32(0, value, false);
    return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
    const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.byteLength;
    }
    return out;
}

function chunk(id: number, body: Uint8Array, options?: { pad?: boolean }): Uint8Array {
    const needsPad = body.byteLength % 2 === 1 && options?.pad !== false;
    const parts = [tag(id), u32le(body.byteLength), body];
    if (needsPad) {
        parts.push(new Uint8Array(1));
    }
    return concatBytes(parts);
}

type FmtOptions = {
    size?: number;
    formatTag?: number;
    channelCount?: number;
    sampleRate?: number;
    byteRate?: number;
    blockAlign?: number;
    bitsPerSample?: number;
    cbSize?: number;
};

function fmtChunk(options: FmtOptions = {}): Uint8Array {
    const size = options.size ?? 18;
    const channelCount = options.channelCount ?? 1;
    const sampleRate = options.sampleRate ?? 48_000;
    const bitsPerSample = options.bitsPerSample ?? 32;
    const blockAlign = options.blockAlign ?? channelCount * 4;
    const byteRate = options.byteRate ?? sampleRate * blockAlign;
    const formatTag = options.formatTag ?? 3;
    const body = new Uint8Array(size);
    const view = new DataView(body.buffer);
    if (size >= 2) {
        view.setUint16(0, formatTag, true);
    }
    if (size >= 4) {
        view.setUint16(2, channelCount, true);
    }
    if (size >= 8) {
        view.setUint32(4, sampleRate, true);
    }
    if (size >= 12) {
        view.setUint32(8, byteRate, true);
    }
    if (size >= 14) {
        view.setUint16(12, blockAlign, true);
    }
    if (size >= 16) {
        view.setUint16(14, bitsPerSample, true);
    }
    if (size >= 18) {
        view.setUint16(16, options.cbSize ?? 0, true);
    }
    return chunk(TAG_FMT, body);
}

function factChunk(sampleFrames: number): Uint8Array {
    return chunk(TAG_FACT, u32le(sampleFrames));
}

function pcmBytes(samples: readonly number[]): Uint8Array {
    return new Uint8Array(Float32Array.from(samples).buffer);
}

function buildWav(
    chunks: Uint8Array[],
    options?: { riffTag?: number; waveTag?: number; riffSize?: number }
): Uint8Array {
    const body = concatBytes(chunks);
    const riffSize = options?.riffSize ?? 4 + body.byteLength;
    return concatBytes([tag(options?.riffTag ?? TAG_RIFF), u32le(riffSize), tag(options?.waveTag ?? TAG_WAVE), body]);
}

function buildStandardWav(
    samples: readonly number[],
    channelCount: 1 | 2,
    sampleRate = 48_000,
    options?: { legacy44?: boolean }
): Uint8Array {
    const frameCount = samples.length / channelCount;
    const chunks: Uint8Array[] = [];
    if (options?.legacy44) {
        chunks.push(fmtChunk({ size: 16, channelCount, sampleRate }));
    } else {
        chunks.push(fmtChunk({ size: 18, channelCount, sampleRate }), factChunk(frameCount));
    }
    chunks.push(chunk(TAG_DATA, pcmBytes(samples)));
    return buildWav(chunks);
}

function makeAudioContext(): AudioContext {
    const createBuffer = vi.fn((channels: number, frames: number, sampleRate: number) => {
        const data = Array.from({ length: channels }, () => new Float32Array(frames));
        return {
            length: frames,
            numberOfChannels: channels,
            sampleRate,
            getChannelData: (channel: number) => data[channel]!,
            copyToChannel: (source: Float32Array, channel: number, offset = 0) => data[channel]!.set(source, offset),
        } as AudioBuffer;
    });
    return { createBuffer } as unknown as AudioContext;
}

function installStorage(
    bytes: Uint8Array,
    options?: {
        onSlice?: (start: number, end: number) => Promise<ArrayBuffer>;
    }
) {
    const sliceCalls: Array<[number, number]> = [];
    const arrayBuffer = vi.fn(() => Promise.reject(new Error('Unexpected whole-file read')));
    const removeEntry = vi.fn(() => Promise.resolve());
    const file = {
        size: bytes.byteLength,
        arrayBuffer,
        slice: (start: number, end: number) => {
            sliceCalls.push([start, end]);
            return {
                arrayBuffer: () =>
                    options?.onSlice ? options.onSlice(start, end) : Promise.resolve(bytes.slice(start, end).buffer),
            };
        },
    };
    Object.defineProperty(globalThis.navigator, 'storage', {
        configurable: true,
        value: {
            getDirectory: vi.fn().mockResolvedValue({
                getFileHandle: vi.fn().mockResolvedValue({
                    getFile: vi.fn().mockResolvedValue(file),
                }),
                removeEntry,
            }),
        },
    });
    return { sliceCalls, arrayBuffer, removeEntry };
}

beforeEach(() => {
    recordingTempFilesBeingRead.clear();
});

afterEach(() => {
    recordingTempFilesBeingRead.clear();
    vi.restoreAllMocks();
});

describe('readRecordingPcm', () => {
    it('reads 58-byte mono and stereo float WAV takes with fact frame counts', async () => {
        const monoBytes = buildStandardWav([0.25, -0.5, 0.75], 1);
        const monoStorage = installStorage(monoBytes);
        const monoContext = makeAudioContext();
        const monoBuffer = await readRecordingPcm(
            { tempFile: 'rec-tmp-mono.pcm' },
            { frameCount: 3, sampleRate: 48_000, channelCount: 1 },
            monoContext,
            () => true
        );
        expect(monoBuffer?.length).toBe(3);
        expect(Array.from(monoBuffer!.getChannelData(0))).toEqual([0.25, -0.5, 0.75]);
        expect(monoStorage.arrayBuffer).not.toHaveBeenCalled();
        expect(monoStorage.sliceCalls).toEqual([
            [0, 58],
            [58, 70],
        ]);

        const stereoBytes = buildStandardWav([0.125, -0.125, 0.25, -0.5, 0.75, -1], 2);
        const stereoStorage = installStorage(stereoBytes);
        const stereoContext = makeAudioContext();
        const stereoBuffer = await readRecordingPcm(
            { tempFile: 'rec-tmp-stereo.pcm' },
            { frameCount: 3, sampleRate: 48_000, channelCount: 2 },
            stereoContext,
            () => true
        );
        expect(stereoBuffer?.length).toBe(3);
        expect(stereoBuffer?.numberOfChannels).toBe(2);
        expect(Array.from(stereoBuffer!.getChannelData(0))).toEqual([0.125, 0.25, 0.75]);
        expect(Array.from(stereoBuffer!.getChannelData(1))).toEqual([-0.125, -0.5, -1]);
        expect(stereoStorage.arrayBuffer).not.toHaveBeenCalled();
        expect(stereoStorage.sliceCalls).toEqual([
            [0, 58],
            [58, 82],
        ]);
    });

    it('reads legacy 44-byte mono and stereo float WAV takes without a fact chunk', async () => {
        const monoBytes = buildStandardWav([0.5, -0.25], 1, 48_000, { legacy44: true });
        const monoStorage = installStorage(monoBytes);
        const monoBuffer = await readRecordingPcm(
            { tempFile: 'rec-tmp-legacy-mono.pcm' },
            { frameCount: 2, sampleRate: 48_000, channelCount: 1 },
            makeAudioContext(),
            () => true
        );
        expect(Array.from(monoBuffer!.getChannelData(0))).toEqual([0.5, -0.25]);
        expect(monoStorage.arrayBuffer).not.toHaveBeenCalled();
        expect(monoStorage.sliceCalls).toEqual([
            [0, 52],
            [44, 52],
        ]);

        const stereoBytes = buildStandardWav([0.5, -0.5, 0.25, -0.75], 2, 44_100, { legacy44: true });
        const stereoStorage = installStorage(stereoBytes);
        const stereoBuffer = await readRecordingPcm(
            { tempFile: 'rec-tmp-legacy-stereo.pcm' },
            { frameCount: 2, sampleRate: 44_100, channelCount: 2 },
            makeAudioContext(),
            () => true
        );
        expect(Array.from(stereoBuffer!.getChannelData(0))).toEqual([0.5, 0.25]);
        expect(Array.from(stereoBuffer!.getChannelData(1))).toEqual([-0.5, -0.75]);
        expect(stereoStorage.arrayBuffer).not.toHaveBeenCalled();
    });

    it('accepts fact before fmt', async () => {
        const bytes = buildWav([
            factChunk(2),
            fmtChunk({ size: 18, channelCount: 1 }),
            chunk(TAG_DATA, pcmBytes([1, -1])),
        ]);
        installStorage(bytes);
        const buffer = await readRecordingPcm(
            { tempFile: 'rec-tmp-fact-first.pcm' },
            { frameCount: 2, sampleRate: 48_000, channelCount: 1 },
            makeAudioContext(),
            () => true
        );
        expect(Array.from(buffer!.getChannelData(0))).toEqual([1, -1]);
    });

    it('skips odd-sized unknown chunks with pad byte and reads unaligned data', async () => {
        const junk = chunk(TAG_JUNK, new Uint8Array([1, 2, 3]));
        const bytes = buildWav([fmtChunk({ size: 18 }), junk, factChunk(2), chunk(TAG_DATA, pcmBytes([0.25, -0.75]))]);
        const storage = installStorage(bytes);
        const buffer = await readRecordingPcm(
            { tempFile: 'rec-tmp-odd-junk.pcm' },
            { frameCount: 2, sampleRate: 48_000, channelCount: 1 },
            makeAudioContext(),
            () => true
        );
        expect(Array.from(buffer!.getChannelData(0))).toEqual([0.25, -0.75]);
        expect(storage.arrayBuffer).not.toHaveBeenCalled();
    });

    it('skips unknown chunk bodies larger than the header buffer without reading them', async () => {
        const junkBody = new Uint8Array(256).fill(0xaa);
        const junk = chunk(TAG_JUNK, junkBody);
        const dataOffset = 12 + junk.byteLength + 26 + 12 + 8;
        const bytes = buildWav([junk, fmtChunk({ size: 18 }), factChunk(2), chunk(TAG_DATA, pcmBytes([0.5, -0.5]))]);
        const storage = installStorage(bytes);
        const buffer = await readRecordingPcm(
            { tempFile: 'rec-tmp-large-junk.pcm' },
            { frameCount: 2, sampleRate: 48_000, channelCount: 1 },
            makeAudioContext(),
            () => true
        );
        expect(Array.from(buffer!.getChannelData(0))).toEqual([0.5, -0.5]);
        expect(storage.arrayBuffer).not.toHaveBeenCalled();
        // Initial read covers [0, 58] (chunk header at 12..20); next read jumps directly past the 256-byte junk body.
        expect(storage.sliceCalls.some(([start, end]) => start >= 20 && start < 20 + 256 && end > start)).toBe(false);
        expect(storage.sliceCalls.at(-1)).toEqual([dataOffset, dataOffset + 8]);
    });

    it('returns null for valid zero-frame files when prefixFrames is 0 and rejects corrupt empty headers', async () => {
        const empty58 = buildStandardWav([], 1);
        installStorage(empty58);
        await expect(
            readRecordingPcm(
                { tempFile: 'rec-tmp-empty-58.pcm' },
                { frameCount: 0, sampleRate: 48_000, channelCount: 1, prefixFrames: 0 },
                makeAudioContext(),
                () => true
            )
        ).resolves.toBeNull();

        const empty44 = buildStandardWav([], 1, 48_000, { legacy44: true });
        installStorage(empty44);
        await expect(
            readRecordingPcm(
                { tempFile: 'rec-tmp-empty-44.pcm' },
                { frameCount: 0, sampleRate: 48_000, channelCount: 1, prefixFrames: 0 },
                makeAudioContext(),
                () => true
            )
        ).resolves.toBeNull();

        const corruptEmpty = buildStandardWav([], 1);
        corruptEmpty[0] = 0x58; // 'X' instead of 'R'
        installStorage(corruptEmpty);
        await expect(
            readRecordingPcm(
                { tempFile: 'rec-tmp-corrupt-empty.pcm' },
                { frameCount: 0, sampleRate: 48_000, channelCount: 1, prefixFrames: 0 },
                makeAudioContext(),
                () => true
            )
        ).rejects.toThrow(/invalid RIFF\/WAVE header/);
    });

    it('reads only prefixFrames when fewer than frameCount are requested', async () => {
        const bytes = buildStandardWav([1, -1, 2, -2, 3, -3], 2);
        const storage = installStorage(bytes);
        const buffer = await readRecordingPcm(
            { tempFile: 'rec-tmp-prefix.pcm' },
            { frameCount: 3, sampleRate: 48_000, channelCount: 2, prefixFrames: 2 },
            makeAudioContext(),
            () => true
        );
        expect(buffer?.length).toBe(2);
        expect(Array.from(buffer!.getChannelData(0))).toEqual([1, 2]);
        expect(Array.from(buffer!.getChannelData(1))).toEqual([-1, -2]);
        expect(storage.sliceCalls).toEqual([
            [0, 58],
            [58, 74],
        ]);
    });

    it('returns null without creating an AudioBuffer when ownership drops during header read', async () => {
        let owned = true;
        const bytes = buildStandardWav([0.25, -0.5], 1);
        const storage = installStorage(bytes, {
            onSlice: (start, end) => {
                owned = false;
                return Promise.resolve(bytes.slice(start, end).buffer);
            },
        });
        const context = makeAudioContext();
        const result = await readRecordingPcm(
            { tempFile: 'rec-tmp-lost-owner.pcm' },
            { frameCount: 2, sampleRate: 48_000, channelCount: 1 },
            context,
            () => owned
        );
        expect(result).toBeNull();
        expect(context.createBuffer).not.toHaveBeenCalled();
        expect(storage.removeEntry).toHaveBeenCalledWith('rec-tmp-lost-owner.pcm');
        expect(recordingTempFilesBeingRead.has('rec-tmp-lost-owner.pcm')).toBe(false);
    });

    it('reads a chunk header and body that straddle byte 58', async () => {
        // 12 (RIFF) + 18 (JUNK: 8 hdr + 10 body) + 26 (fmt 18) = 56 -> fact header (8 bytes) straddles 58.
        const junk = chunk(TAG_JUNK, new Uint8Array(10));
        const bytes = buildWav([junk, fmtChunk({ size: 18 }), factChunk(2), chunk(TAG_DATA, pcmBytes([0.25, -0.5]))]);
        const storage = installStorage(bytes);
        const buffer = await readRecordingPcm(
            { tempFile: 'rec-tmp-straddle.pcm' },
            { frameCount: 2, sampleRate: 48_000, channelCount: 1 },
            makeAudioContext(),
            () => true
        );
        expect(Array.from(buffer!.getChannelData(0))).toEqual([0.25, -0.5]);
        expect(storage.arrayBuffer).not.toHaveBeenCalled();

        // 12 (RIFF) + 10 (JUNK: 8 hdr + 2 body) + 26 (fmt 18) + 8 (fact hdr) = 56 -> fact body (4 bytes) straddles 58.
        const bodyStraddle = buildWav([
            chunk(TAG_JUNK, new Uint8Array(2)),
            fmtChunk({ size: 18 }),
            factChunk(2),
            chunk(TAG_DATA, pcmBytes([0.75, -0.25])),
        ]);
        const bodyStorage = installStorage(bodyStraddle);
        const bodyBuffer = await readRecordingPcm(
            { tempFile: 'rec-tmp-body-straddle.pcm' },
            { frameCount: 2, sampleRate: 48_000, channelCount: 1 },
            makeAudioContext(),
            () => true
        );
        expect(Array.from(bodyBuffer!.getChannelData(0))).toEqual([0.75, -0.25]);
        expect(bodyStorage.arrayBuffer).not.toHaveBeenCalled();
    });

    it('accepts a zero-length unknown chunk', async () => {
        const bytes = buildWav([
            fmtChunk({ size: 18 }),
            chunk(TAG_JUNK, new Uint8Array(0)),
            factChunk(2),
            chunk(TAG_DATA, pcmBytes([0.5, -0.25])),
        ]);
        installStorage(bytes);
        const buffer = await readRecordingPcm(
            { tempFile: 'rec-tmp-zero-junk.pcm' },
            { frameCount: 2, sampleRate: 48_000, channelCount: 1 },
            makeAudioContext(),
            () => true
        );
        expect(Array.from(buffer!.getChannelData(0))).toEqual([0.5, -0.25]);
    });

    it('reads multi-window PCM (> 256 KiB) from a legacy 44-byte float WAV', async () => {
        const frameCount = 65_600;
        const samples = Array.from({ length: frameCount }, (_, index) => (index % 17) / 16 - 0.5);
        const bytes = buildStandardWav(samples, 1, 48_000, { legacy44: true });
        const storage = installStorage(bytes);
        const buffer = await readRecordingPcm(
            { tempFile: 'rec-tmp-legacy-multi.pcm' },
            { frameCount, sampleRate: 48_000, channelCount: 1 },
            makeAudioContext(),
            () => true
        );
        expect(buffer?.length).toBe(frameCount);
        expect(buffer?.getChannelData(0)[0]).toBeCloseTo(samples[0]!, 6);
        expect(buffer?.getChannelData(0)[65_536]).toBeCloseTo(samples[65_536]!, 6);
        expect(buffer?.getChannelData(0)[frameCount - 1]).toBeCloseTo(samples[frameCount - 1]!, 6);
        expect(storage.sliceCalls).toEqual([
            [0, 58],
            [44, 44 + 262_144],
            [44 + 262_144, bytes.byteLength],
        ]);
        expect(storage.arrayBuffer).not.toHaveBeenCalled();
    });

    it('rejects out-of-range prefixFrames and fractional frameCount before reading storage', async () => {
        const storage = installStorage(buildStandardWav([0.25], 1));
        await expect(
            readRecordingPcm(
                { tempFile: 'rec-tmp-bad-prefix.pcm' },
                { frameCount: 1, sampleRate: 48_000, channelCount: 1, prefixFrames: 2 },
                makeAudioContext(),
                () => true
            )
        ).rejects.toThrow(/outside the finalized recording/);
        expect(storage.sliceCalls).toEqual([]);

        const legacyStorage = installStorage(buildWav([fmtChunk({ size: 16 }), chunk(TAG_DATA, new Uint8Array(6))]));
        await expect(
            readRecordingPcm(
                { tempFile: 'rec-tmp-fractional-frames.pcm' },
                { frameCount: 1.5, sampleRate: 48_000, channelCount: 1, prefixFrames: 1 },
                makeAudioContext(),
                () => true
            )
        ).rejects.toThrow(/outside the finalized recording/);
        expect(legacyStorage.sliceCalls).toEqual([]);
    });

    it.each<[string, Uint8Array, 1 | 2, number, RegExp]>([
        ['truncated shorter than 12 bytes', new Uint8Array(11), 1, 0, /shorter than a RIFF header/],
        [
            'truncated chunk header',
            buildWav([new Uint8Array([0x66, 0x6d, 0x74, 0x20, 0x10, 0])]),
            1,
            0,
            /truncated chunk header/,
        ],
        [
            'bad RIFF tag',
            buildWav([fmtChunk(), factChunk(1), chunk(TAG_DATA, pcmBytes([0]))], { riffTag: 0x58494646 }),
            1,
            1,
            /invalid RIFF\/WAVE header/,
        ],
        [
            'bad WAVE tag',
            buildWav([fmtChunk(), factChunk(1), chunk(TAG_DATA, pcmBytes([0]))], { waveTag: 0x58415645 }),
            1,
            1,
            /invalid RIFF\/WAVE header/,
        ],
        ['riffSize less than 4', buildWav([], { riffSize: 3 }), 1, 0, /unexpected byte length/],
        [
            'riffSize mismatch',
            buildWav([fmtChunk(), factChunk(1), chunk(TAG_DATA, pcmBytes([0]))], { riffSize: 999 }),
            1,
            1,
            /unexpected byte length/,
        ],
        [
            'duplicate fmt chunk',
            buildWav([fmtChunk(), fmtChunk(), factChunk(1), chunk(TAG_DATA, pcmBytes([0]))]),
            1,
            1,
            /duplicate fmt chunks/,
        ],
        [
            'unsupported fmt size 14',
            buildWav([fmtChunk({ size: 14 }), factChunk(1), chunk(TAG_DATA, pcmBytes([0]))]),
            1,
            1,
            /unsupported fmt chunk size/,
        ],
        [
            'unsupported fmt size 20',
            buildWav([fmtChunk({ size: 20 }), factChunk(1), chunk(TAG_DATA, pcmBytes([0]))]),
            1,
            1,
            /unsupported fmt chunk size/,
        ],
        [
            'non-float wFormatTag',
            buildWav([fmtChunk({ formatTag: 1 }), factChunk(1), chunk(TAG_DATA, pcmBytes([0]))]),
            1,
            1,
            /format does not match capture metadata/,
        ],
        [
            'wrong bit depth',
            buildWav([fmtChunk({ bitsPerSample: 24 }), factChunk(1), chunk(TAG_DATA, pcmBytes([0]))]),
            1,
            1,
            /format does not match capture metadata/,
        ],
        [
            'wrong channel count',
            buildWav([fmtChunk({ channelCount: 2 }), factChunk(1), chunk(TAG_DATA, pcmBytes([0, 0]))]),
            1,
            1,
            /format does not match capture metadata/,
        ],
        [
            'wrong sample rate',
            buildWav([fmtChunk({ sampleRate: 44_100 }), factChunk(1), chunk(TAG_DATA, pcmBytes([0]))]),
            1,
            1,
            /format does not match capture metadata/,
        ],
        [
            'wrong blockAlign',
            buildWav([fmtChunk({ blockAlign: 8 }), factChunk(1), chunk(TAG_DATA, pcmBytes([0]))]),
            1,
            1,
            /format does not match capture metadata/,
        ],
        [
            'wrong byteRate',
            buildWav([fmtChunk({ byteRate: 1234 }), factChunk(1), chunk(TAG_DATA, pcmBytes([0]))]),
            1,
            1,
            /format does not match capture metadata/,
        ],
        [
            'non-zero cbSize',
            buildWav([fmtChunk({ size: 18, cbSize: 2 }), factChunk(1), chunk(TAG_DATA, pcmBytes([0]))]),
            1,
            1,
            /unsupported fmt extension size/,
        ],
        [
            'missing fact with fmt size 18',
            buildWav([fmtChunk({ size: 18 }), chunk(TAG_DATA, pcmBytes([0]))]),
            1,
            1,
            /missing its fact chunk/,
        ],
        [
            'legacy fmt 16 with mismatched fact chunk',
            buildWav([fmtChunk({ size: 16 }), factChunk(2), chunk(TAG_DATA, pcmBytes([0]))]),
            1,
            1,
            /fact frame count does not match capture metadata/,
        ],
        [
            'duplicate fact chunk',
            buildWav([fmtChunk(), factChunk(1), factChunk(1), chunk(TAG_DATA, pcmBytes([0]))]),
            1,
            1,
            /duplicate fact chunks/,
        ],
        [
            'fact chunk size not 4',
            buildWav([fmtChunk(), chunk(TAG_FACT, new Uint8Array(8)), chunk(TAG_DATA, pcmBytes([0]))]),
            1,
            1,
            /unsupported fact chunk size/,
        ],
        [
            'mono fact dwSampleLength mismatch',
            buildWav([fmtChunk(), factChunk(2), chunk(TAG_DATA, pcmBytes([0]))]),
            1,
            1,
            /fact frame count does not match capture metadata/,
        ],
        [
            'stereo fact holds totalSamples instead of frames',
            buildWav([fmtChunk({ channelCount: 2 }), factChunk(4), chunk(TAG_DATA, pcmBytes([0, 0, 0, 0]))]),
            2,
            2,
            /fact frame count does not match capture metadata/,
        ],
        [
            'data before fmt',
            buildWav([chunk(TAG_DATA, pcmBytes([0])), fmtChunk(), factChunk(1)]),
            1,
            1,
            /data chunk preceded its fmt chunk/,
        ],
        ['missing data chunk', buildWav([fmtChunk(), factChunk(1)]), 1, 1, /missing its data chunk/],
        [
            'data size mismatch',
            buildWav([fmtChunk(), factChunk(1), chunk(TAG_DATA, pcmBytes([0, 0]))]),
            1,
            1,
            /unexpected byte length/,
        ],
        [
            'trailing chunk after data',
            buildWav([fmtChunk(), factChunk(1), chunk(TAG_DATA, pcmBytes([0])), chunk(TAG_JUNK, new Uint8Array(2))]),
            1,
            1,
            /trailing bytes after its data chunk/,
        ],
        [
            'missing odd-chunk pad byte',
            buildWav([
                fmtChunk(),
                chunk(TAG_JUNK, new Uint8Array([1, 2, 3]), { pad: false }),
                factChunk(1),
                chunk(TAG_DATA, pcmBytes([0])),
            ]),
            1,
            1,
            /extends beyond the backing file/,
        ],
        [
            'trailing odd-sized JUNK chunk at EOF missing pad byte',
            buildWav([chunk(TAG_JUNK, new Uint8Array([1, 2, 3]), { pad: false })]),
            1,
            0,
            /extends beyond the backing file/,
        ],
        [
            'huge unknown chunk size past EOF',
            buildWav([
                concatBytes([tag(TAG_JUNK), u32le(0x10_0000)]),
                fmtChunk(),
                factChunk(1),
                chunk(TAG_DATA, pcmBytes([0])),
            ]),
            1,
            1,
            /extends beyond the backing file/,
        ],
        [
            'max uint32 unknown chunk size',
            buildWav([
                concatBytes([tag(TAG_JUNK), u32le(0xffff_ffff)]),
                fmtChunk(),
                factChunk(1),
                chunk(TAG_DATA, pcmBytes([0])),
            ]),
            1,
            1,
            /extends beyond the backing file/,
        ],
    ])('rejects %s', async (_label, bytes, channelCount, frameCount, expectedError) => {
        const storage = installStorage(bytes);
        await expect(
            readRecordingPcm(
                { tempFile: 'rec-tmp-invalid.pcm' },
                { frameCount, sampleRate: 48_000, channelCount },
                makeAudioContext(),
                () => true
            )
        ).rejects.toThrow(expectedError);
        expect(storage.arrayBuffer).not.toHaveBeenCalled();
    });

    it('rejects trailing bytes after data when riffSize includes the extra bytes', async () => {
        const base = buildWav([fmtChunk(), factChunk(1), chunk(TAG_DATA, pcmBytes([0]))]);
        const withTrailer = concatBytes([base, new Uint8Array(2)]);
        new DataView(withTrailer.buffer).setUint32(4, withTrailer.byteLength - 8, true);
        installStorage(withTrailer);
        await expect(
            readRecordingPcm(
                { tempFile: 'rec-tmp-trailer.pcm' },
                { frameCount: 1, sampleRate: 48_000, channelCount: 1 },
                makeAudioContext(),
                () => true
            )
        ).rejects.toThrow(/trailing bytes after its data chunk/);
    });

    it('rejects an incomplete header slice read', async () => {
        const bytes = buildStandardWav([0.25, -0.5], 1);
        installStorage(bytes, {
            onSlice: (start, end) => Promise.resolve(bytes.slice(start, end - 1).buffer),
        });
        await expect(
            readRecordingPcm(
                { tempFile: 'rec-tmp-short-header-slice.pcm' },
                { frameCount: 2, sampleRate: 48_000, channelCount: 1 },
                makeAudioContext(),
                () => true
            )
        ).rejects.toThrow(/incomplete slice/);
    });
});
