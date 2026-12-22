import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { installStemSpoolStorage } from '../../../__tests__/installStemSpoolStorage';
import { type ExportAudioSource } from '../../../models/ExportAudioSource';
import { createDeliveryPcmSource } from '../../../repositories/audioEncoders/createDeliveryPcmSource';
import { createPcmBlockReader } from '../../../repositories/audioEncoders/createPcmBlockReader';
import { readExportPcmBlock } from '../../../repositories/audioEncoders/readExportPcmBlock';
import { createStemSet } from '../createStemSet';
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

        await set.add(counted(stem(), measuring), { name: 'Kick', stemId: 'kick', index: 0, total: 1 });
        await set.writeHeld();
        await set.dispose();

        // The copy to disk reads the stem once for each of its two channels.
        expect(measuring.frames).toBe(oneConversionEach + 2 * FRAMES);
        expect(writing.frames).toBe(oneConversionEach);
    });
});
