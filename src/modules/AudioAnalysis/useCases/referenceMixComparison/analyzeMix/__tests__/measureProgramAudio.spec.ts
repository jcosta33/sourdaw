import { describe, expect, it } from 'vitest';

import { alternatingPlateaus, compress, PHRASE_SAMPLE_RATE, phrasesWithGaps } from '#/helpers/__tests__/phraseSignals';

import {
    measureDynamicRange,
    type ProgramAudioSource,
} from '../../../../services/agentObjectiveAnalysis/measureDynamicRange';
import { measureProgramAudio } from '../measureProgramAudio';

function source(...channels: Float32Array[]): ProgramAudioSource {
    return {
        numberOfChannels: channels.length,
        length: channels[0]?.length ?? 0,
        sampleRate: PHRASE_SAMPLE_RATE,
        getChannelData: (channel) => channels[channel]!,
    };
}

function dynamicRangeOf(...programAudio: ProgramAudioSource[]): number {
    const analysis = measureProgramAudio(programAudio);
    if (analysis === null) {
        throw new Error('Expected programme audio.');
    }
    return analysis.dynamicRange;
}

function sine(peakDbfs: number, seconds: number): Float32Array {
    const amplitude = 10 ** (peakDbfs / 20);
    return Float32Array.from(
        { length: Math.round(seconds * PHRASE_SAMPLE_RATE) },
        (_, index) => amplitude * Math.sin((2 * Math.PI * 220 * index) / PHRASE_SAMPLE_RATE)
    );
}

describe('the dynamic range estimate', () => {
    it('falls when a track with silent gaps is compressed', () => {
        const dry = phrasesWithGaps(2);

        expect(dynamicRangeOf(source(dry))).toBeCloseTo(13.04, 1);
        expect(dynamicRangeOf(source(compress(dry)))).toBeCloseTo(10.54, 1);
    });

    it('reads above 40 dB, and falls under compression, over room noise in the gaps', () => {
        const dry = phrasesWithGaps(2, -60);

        expect(dynamicRangeOf(source(dry))).toBeCloseTo(52.1, 1);
        expect(dynamicRangeOf(source(compress(dry)))).toBeCloseTo(33.14, 1);
    });

    it('reads the same phrases alike with and without gaps, within 0.2 dB', () => {
        const withoutGaps = phrasesWithGaps(0);
        const withGaps = phrasesWithGaps(2);

        for (const [left, right] of [
            [withoutGaps, withGaps],
            [compress(withoutGaps), compress(withGaps)],
        ] as const) {
            expect(Math.abs(dynamicRangeOf(source(left)) - dynamicRangeOf(source(right)))).toBeLessThan(0.2);
        }
    });

    it('counts every frame of a track with no gaps, however far apart its levels sit', () => {
        // Read by a separate frame-percentile calculation with no gate: the two plateaus are 28 dB apart.
        expect(dynamicRangeOf(source(alternatingPlateaus()))).toBeCloseTo(31.348497, 5);
        expect(dynamicRangeOf(source(phrasesWithGaps(0)))).toBeCloseTo(13.030264, 5);
    });

    it('reads the channel average of a stereo file and pools the frames of several buffers', () => {
        const dry = phrasesWithGaps(2);
        const mono = dynamicRangeOf(source(dry));
        const silent = new Float32Array(dry.length);

        expect(dynamicRangeOf(source(silent, dry))).toBeCloseTo(mono, 5);
        expect(dynamicRangeOf(source(dry), source(silent))).toBeCloseTo(mono, 5);
        expect(dynamicRangeOf(source(dry), source(dry))).toBeCloseTo(mono, 2);
    });

    it('keeps the ungated figure for material that stays below -70 dBFS throughout', () => {
        // The phrases 72 dB down, so every frame is under the floor; the figure is the one they read at full level.
        const faint = phrasesWithGaps(0).map((sample) => sample * 10 ** (-72 / 20));

        expect(measureDynamicRange([source(faint)])).toBeCloseTo(13.030263, 5);
    });

    it('reads faint material with digital silence around it like the same material without', () => {
        const faint = phrasesWithGaps(2).map((sample) => sample * 10 ** (-72 / 20));

        expect(measureDynamicRange([source(faint)])).toBeCloseTo(13.04, 1);
    });

    it('has no figure for digital silence or a buffer shorter than one frame', () => {
        const silence = source(new Float32Array(PHRASE_SAMPLE_RATE));

        expect(measureDynamicRange([silence])).toBeNull();
        expect(measureDynamicRange([source(sine(-20, 0.01))])).toBeNull();
    });
});
