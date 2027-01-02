import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { installStemSpoolStorage } from '../../../__tests__/installStemSpoolStorage';
import { type ExportAudioSource } from '../../../models/ExportAudioSource';
import { createDeliveryPcmSource } from '../../../repositories/audioEncoders/createDeliveryPcmSource';
import { createPcmBlockReader } from '../../../repositories/audioEncoders/createPcmBlockReader';
import { readExportPcmBlock } from '../../../repositories/audioEncoders/readExportPcmBlock';
import { sweepAbandonedStemSpools } from '../../../repositories/audioExport/sweepAbandonedStemSpools';
import { createStemSet, type StemTargetNormalization } from '../createStemSet';
import { prepareDeliveryTarget } from '../prepareDeliveryTarget';

const BLOCK = 4096;
const FRAMES = 2 * BLOCK;
const delivery = { normalization: 'off' as const, channels: 2, targetLufs: -14, ceilingDbTp: -1 };
const at48k = { ...delivery, sampleRate: 48_000 };
const at96k = { ...delivery, sampleRate: 96_000 };

/** The same PCM, counting every frame asked of it. */
function counted(source: ExportAudioSource, count: { frames: number }): ExportAudioSource {
    return {
        length: source.length,
        numberOfChannels: source.numberOfChannels,
        sampleRate: source.sampleRate,
        setPeak: source.setPeak,
        readChannels: (start, length) => {
            count.frames += length;
            return readExportPcmBlock({ source, start, length });
        },
    };
}

function stem(): ExportAudioSource {
    const channel = Float32Array.from({ length: FRAMES }, (_, frame) => Math.sin(frame / 7) * 1.5);
    return { length: FRAMES, numberOfChannels: 2, sampleRate: 44_100, getChannelData: () => channel };
}

/** What reading the whole stem once, converted to `sampleRate`, asks of its source. */
function framesPerConversion(sampleRate: number): number {
    const count = { frames: 0 };
    const converted = createDeliveryPcmSource({ source: counted(stem(), count), sampleRate, channels: 2 });
    for (let start = 0; start < converted.length; start += BLOCK) {
        readExportPcmBlock({ source: converted, start, length: Math.min(BLOCK, converted.length - start) });
    }
    return count.frames;
}

const BURST_FRAMES = 256;

/** A stereo stem that is silent but for `height` at `frames`, the right channel scaled by `right`. */
function burst(frames: readonly number[], height: number, right: number): ExportAudioSource {
    const left = new Float32Array(BURST_FRAMES);
    for (const frame of frames) {
        left[frame] = height;
    }
    const pcm = [left, left.map((sample) => sample * right)];
    return {
        length: BURST_FRAMES,
        numberOfChannels: 2,
        sampleRate: 44_100,
        getChannelData: (channel) => pcm[channel]!,
    };
}

/** The highest sample of the stem as a file of this rate and layout holds it, before any gain. */
function peakAt(source: ExportAudioSource, sampleRate: number, channels: number): number {
    const converted = createDeliveryPcmSource({ source, sampleRate, channels });
    const block = readExportPcmBlock({ source: converted, start: 0, length: converted.length });
    return Math.max(...block.flatMap((samples) => Array.from(samples, Math.abs)));
}

describe('createStemSet', () => {
    let storage: ReturnType<typeof installStemSpoolStorage>;

    beforeEach(() => {
        storage = installStemSpoolStorage();
    });

    afterEach(() => {
        storage.restore();
    });

    it('converts a held stem once per layout to measure it and once per written file', async () => {
        const measuring = { frames: 0 };
        const writing = { frames: 0 };
        const set = createStemSet({
            deliveries: [
                { formats: ['wav', 'flac'], bitDepth: 16, normalization: 'off' },
                { formats: ['wav'], bitDepth: 24, normalization: 'off' },
            ],
            layOut: () => [
                { ...at48k, formats: ['wav', 'flac'], bitDepth: 16 },
                { ...at96k, formats: ['wav'], bitDepth: 24 },
            ],
            write: async (held) => {
                for (const target of [at48k, at96k]) {
                    const prepared = await prepareDeliveryTarget({
                        source: counted(held, writing),
                        target,
                        checkCancelled: () => {},
                    });
                    const pcm = createPcmBlockReader({ source: prepared.source, bitDepth: 16 });
                    for (let start = 0; start < prepared.source.length; start += BLOCK) {
                        pcm.read(BLOCK);
                    }
                }
            },
            checkCancelled: () => {},
        });
        const oneConversionEach = framesPerConversion(48_000) + framesPerConversion(96_000);

        await set.plan({ stemCount: 1, frameCount: FRAMES, channelCount: 2 });
        await set.add(counted(stem(), measuring), { name: 'Kick', stemId: 'kick', index: 0, total: 1 });
        await set.writeHeld();
        await set.dispose();

        // The copy to disk reads the stem once for each of its two channels.
        expect(measuring.frames).toBe(oneConversionEach + 2 * FRAMES);
        expect(writing.frames).toBe(oneConversionEach);
    });

    it('keeps the stems of a running set when another run sweeps', async () => {
        const names: string[] = [];
        const set = createStemSet({
            deliveries: [{ formats: ['wav'], bitDepth: 16, normalization: 'off' }],
            layOut: () => [{ ...at48k, formats: ['wav'], bitDepth: 16 }],
            write: async (_held, held) => {
                names.push(held.name);
            },
            checkCancelled: () => {},
        });

        await set.plan({ stemCount: 2, frameCount: FRAMES, channelCount: 2 });
        for (const [index, name] of ['kick', 'snare'].entries()) {
            await set.add(stem(), { name, stemId: name, index, total: 2 });
            const spooled = storage.files();
            await sweepAbandonedStemSpools();
            expect(spooled).toHaveLength(index + 1);
            expect(storage.files()).toEqual(spooled);
        }
        await set.writeHeld();
        await set.dispose();

        expect(names).toEqual(['kick', 'snare']);
    });

    it('gives the Web Lock back when it is disposed', async () => {
        const set = createStemSet({
            deliveries: [{ formats: ['wav'], bitDepth: 16, normalization: 'off' }],
            layOut: () => [{ ...at48k, formats: ['wav'], bitDepth: 16 }],
            write: async () => {},
            checkCancelled: () => {},
        });
        await set.plan({ stemCount: 1, frameCount: FRAMES, channelCount: 2 });
        expect(storage.locks.requestedNames).toHaveLength(1);
        const name = storage.locks.requestedNames[0]!;
        const isFree = () => storage.locks.locks.request(name, { ifAvailable: true }, (lock) => lock !== null);
        await expect(isFree()).resolves.toBe(false);

        await set.dispose();

        await expect(isFree()).resolves.toBe(true);
    });

    /** Ten stereo stems of 3125 s at 48 kHz, 12 GB of float PCM: more than the browser's capped figure. */
    async function planTwelveGigabytes(available: number): Promise<void> {
        storage.controls.estimate = async () => ({ quota: 5000 + available, usage: 5000 });
        const set = createStemSet({
            deliveries: [{ formats: ['wav'], bitDepth: 16, normalization: 'off' }],
            layOut: () => [{ ...at48k, formats: ['wav'], bitDepth: 16 }],
            write: async () => {},
            checkCancelled: () => {},
        });
        try {
            await set.plan({ stemCount: 10, frameCount: 150_000_000, channelCount: 2 });
        } finally {
            await set.dispose();
        }
    }

    it.each([10 * 1024 ** 3, 10 * 1024 ** 3 - 1024 ** 2, 10 * 1024 ** 3 + 1024 ** 2])(
        'does not refuse on the browser cap of %d available bytes',
        async (available) => {
            await expect(planTwelveGigabytes(available)).resolves.toBeUndefined();
        }
    );

    it.each([
        ['5.4 GB', 5 * 1024 ** 3],
        ['11.8 GB', 11 * 1024 ** 3],
        ['10.7 GB', 10 * 1024 ** 3 - 1024 ** 2 - 1],
    ])('refuses a set of 12 GB when %s is available', async (described, available) => {
        await expect(planTwelveGigabytes(available)).rejects.toThrow(`needs 12.0 GB and ${described} is available`);
    });

    it('sweeps the other leftovers when one cannot be removed', async () => {
        const stuck = 'stem-spool-00000000-0000-4000-8000-000000000001-0.pcm';
        await storage.seed(stuck);
        await storage.seed('stem-spool-00000000-0000-4000-8000-000000000002-0.pcm');
        storage.controls.stuck = [stuck];

        await sweepAbandonedStemSpools();

        expect(storage.files()).toEqual([stuck]);
    });

    // Each case puts the set's highest peak in one layout only, so leaving that layout out is seen.
    it.each([
        { layout: '44100:2', frames: [73], right: 1 },
        { layout: '48000:2', frames: [73, 74], right: -1 },
        { layout: '96000:1', frames: [90, 91], right: 1 },
    ])('takes the set peak from the $layout files when they peak highest', async ({ layout, frames, right }) => {
        const stems = [burst([20], 0.5, 1), burst(frames, 1.2, right)];
        const scaled = [
            { sampleRate: 44_100, channels: 2 },
            { sampleRate: 48_000, channels: 2 },
            { sampleRate: 96_000, channels: 1 },
        ];
        const highest = new Map(
            scaled.map(({ sampleRate, channels }) => [
                `${sampleRate}:${channels}`,
                Math.max(...stems.map((source) => peakAt(source, sampleRate, channels))),
            ])
        );
        const named = highest.get(layout)!;
        const others = new Map(highest);
        others.delete(layout);
        for (const [other, peak] of others) {
            expect(named, `${layout} over ${other}`).toBeGreaterThan(peak + 0.01);
        }

        const setPeaks: (number | undefined)[] = [];
        const written: number[] = [];
        const mixed = { ...delivery, sampleRate: 44_100 };
        const mono = { ...delivery, sampleRate: 96_000, channels: 1 };
        const set = createStemSet({
            deliveries: [
                { formats: ['wav', 'opus'], bitDepth: 16, normalization: 'off' },
                { formats: ['wav'], bitDepth: 16, normalization: 'off' },
                { formats: ['wav'], bitDepth: 16, normalization: 'r128' },
            ],
            layOut: () => [
                { ...mixed, formats: ['wav', 'opus'], bitDepth: 16 },
                { ...mono, formats: ['wav'], bitDepth: 16 },
                { ...delivery, sampleRate: 96_000, normalization: 'r128', formats: ['wav'], bitDepth: 16 },
            ],
            write: async (held) => {
                setPeaks.push(held.setPeak);
                for (const target of [mixed, { ...mixed, sampleRate: 48_000 }, mono]) {
                    const prepared = await prepareDeliveryTarget({ source: held, target, checkCancelled: () => {} });
                    const pcm = createPcmBlockReader({ source: prepared.source, bitDepth: 32 });
                    for (const channel of pcm.read(BLOCK).channels) {
                        written.push(Math.max(...Array.from(channel, Math.abs)));
                    }
                }
            },
            checkCancelled: () => {},
        });

        await set.plan({ stemCount: stems.length, frameCount: BURST_FRAMES, channelCount: 2 });
        for (const [index, source] of stems.entries()) {
            await set.add(source, { name: `s${index}`, stemId: `s${index}`, index, total: stems.length });
        }
        await set.writeHeld();
        await set.dispose();

        expect(setPeaks).toHaveLength(stems.length);
        for (const setPeak of setPeaks) {
            expect(setPeak).toBeCloseTo(named, 6);
        }
        expect(Math.max(...written)).toBeLessThanOrEqual(1);
        expect(Math.max(...written)).toBeCloseTo(1, 6);
    });

    it('derives one gain per loudness-normalised target from the summed mix', async () => {
        const frames = 48_000;
        const rate = 48_000;
        const makeSine = (hz: number, amplitude: number): ExportAudioSource => {
            const pcm = [0, 1].map((channel) =>
                Float32Array.from(
                    { length: frames },
                    (_, frame) => amplitude * Math.sin((2 * Math.PI * hz * frame) / rate + channel * 0.37)
                )
            );
            return { length: frames, numberOfChannels: 2, sampleRate: rate, getChannelData: (c) => pcm[c]! };
        };
        const quietStem = makeSine(431, 0.02);
        const loudStem = makeSine(733, 0.1);
        const mixChannels = [0, 1].map((channel) =>
            Float32Array.from(
                { length: frames },
                (_, frame) => quietStem.getChannelData(channel)[frame]! + loudStem.getChannelData(channel)[frame]!
            )
        );
        const mixSource: ExportAudioSource = {
            length: frames,
            numberOfChannels: 2,
            sampleRate: rate,
            getChannelData: (c) => mixChannels[c]!,
        };
        const targets = [
            { sampleRate: rate, channels: 2, normalization: 'r128' as const, targetLufs: -14, ceilingDbTp: -1 },
            { sampleRate: rate, channels: 2, normalization: 'r128' as const, targetLufs: -23, ceilingDbTp: -1 },
        ];
        const set = createStemSet({
            deliveries: targets.map(() => ({ formats: ['wav'], bitDepth: 24, normalization: 'r128' })),
            layOut: () => targets.map((target) => ({ ...target, formats: ['wav'], bitDepth: 24 })),
            write: async () => {},
            checkCancelled: () => {},
        });

        await set.plan({ stemCount: 2, frameCount: frames, channelCount: 2 });
        await set.add(quietStem, { name: 'Quiet', stemId: 'quiet', index: 0, total: 2 });
        await set.add(loudStem, { name: 'Loud', stemId: 'loud', index: 1, total: 2 });
        await set.writeHeld();
        await set.dispose();

        const norm14 = set.normalizationFor(targets[0]!);
        const norm23 = set.normalizationFor(targets[1]!);
        const expected14 = await prepareDeliveryTarget({
            source: mixSource,
            target: targets[0]!,
            checkCancelled: () => {},
        });
        const expected23 = await prepareDeliveryTarget({
            source: mixSource,
            target: targets[1]!,
            checkCancelled: () => {},
        });
        const quietOwn14 = await prepareDeliveryTarget({
            source: quietStem,
            target: targets[0]!,
            checkCancelled: () => {},
        });

        expect(norm14).toBeDefined();
        expect(norm23).toBeDefined();
        expect(norm14!.appliedGain).toBeCloseTo(expected14.normalization!.appliedGain, 6);
        expect(norm23!.appliedGain).toBeCloseTo(expected23.normalization!.appliedGain, 6);
        expect(20 * Math.log10(norm14!.appliedGain / norm23!.appliedGain)).toBeCloseTo(9, 4);
        expect(Math.abs(norm14!.appliedGain - quietOwn14.normalization!.appliedGain)).toBeGreaterThan(1);
        expect(storage.files()).toEqual([]);
    });

    it('turns cancelling stems down together when one stem exceeds full scale after mix gain', async () => {
        const frames = 48_000;
        const rate = 48_000;
        const stemAChannels = [0, 1].map((channel) =>
            Float32Array.from(
                { length: frames },
                (_, frame) =>
                    0.8 * Math.sin((2 * Math.PI * 500 * frame) / rate + channel * 0.2) +
                    0.05 * Math.sin((2 * Math.PI * 733 * frame) / rate + channel * 0.2)
            )
        );
        const stemBChannels = [0, 1].map((channel) =>
            Float32Array.from(
                { length: frames },
                (_, frame) => -0.8 * Math.sin((2 * Math.PI * 500 * frame) / rate + channel * 0.2)
            )
        );
        const stemA: ExportAudioSource = {
            length: frames,
            numberOfChannels: 2,
            sampleRate: rate,
            getChannelData: (c) => stemAChannels[c]!,
        };
        const stemB: ExportAudioSource = {
            length: frames,
            numberOfChannels: 2,
            sampleRate: rate,
            getChannelData: (c) => stemBChannels[c]!,
        };
        const target = {
            sampleRate: rate,
            channels: 2,
            normalization: 'r128' as const,
            targetLufs: -14,
            ceilingDbTp: -1,
        };
        const writtenPeaks: number[] = [];
        const writtenGains: number[] = [];
        let norm: StemTargetNormalization | undefined;
        const set = createStemSet({
            deliveries: [{ formats: ['wav'], bitDepth: 24, normalization: 'r128' }],
            layOut: () => [{ ...target, formats: ['wav'], bitDepth: 24 }],
            write: async (held) => {
                norm = set.normalizationFor(target);
                const prepared = await prepareDeliveryTarget({
                    source: held,
                    target,
                    precomputedNormalization: norm,
                    checkCancelled: () => {},
                });
                const reader = createPcmBlockReader({
                    source: prepared.source,
                    bitDepth: 32,
                    dither: { mode: 'none' },
                });
                const { channels } = reader.read(frames);
                const peak = Math.max(...channels.flatMap((c) => Array.from(c, Math.abs)));
                writtenPeaks.push(peak);
                writtenGains.push(prepared.source.gain! * reader.gain);
            },
            checkCancelled: () => {},
        });

        await set.plan({ stemCount: 2, frameCount: frames, channelCount: 2 });
        await set.add(stemA, { name: 'A', stemId: 'a', index: 0, total: 2 });
        await set.add(stemB, { name: 'B', stemId: 'b', index: 1, total: 2 });
        await set.writeHeld();
        await set.dispose();

        expect(norm).toBeDefined();
        expect(norm!.limitedByCeiling).toBe(false);
        expect(norm!.limitedByStemPeak).toBe(true);
        expect(norm!.setPeak).toBeGreaterThan(1);
        expect(writtenPeaks[0]).toBeLessThanOrEqual(1);
        expect(writtenPeaks[0]).toBeCloseTo(1, 5);
        expect(writtenPeaks[1]).toBeLessThanOrEqual(1);
        expect(writtenGains[0]).toBeCloseTo(writtenGains[1]!, 6);
    });

    it('cleans up mix spool files if disposed before writeHeld', async () => {
        const set = createStemSet({
            deliveries: [{ formats: ['wav'], bitDepth: 24, normalization: 'r128' }],
            layOut: () => [
                {
                    sampleRate: 44_100,
                    channels: 2,
                    normalization: 'r128',
                    targetLufs: -14,
                    ceilingDbTp: -1,
                    formats: ['wav'],
                    bitDepth: 24,
                },
            ],
            write: async () => {},
            checkCancelled: () => {},
        });

        await set.plan({ stemCount: 2, frameCount: FRAMES, channelCount: 2 });
        await set.add(stem(), { name: 'Kick', stemId: 'kick', index: 0, total: 2 });
        await set.add(stem(), { name: 'Snare', stemId: 'snare', index: 1, total: 2 });
        expect(storage.files()).toHaveLength(3);

        await set.dispose();

        expect(storage.files()).toEqual([]);
    });
});
