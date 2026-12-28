import { describe, expect, it } from 'vitest';

import {
    alternatingPlateaus,
    applyGain,
    compress,
    PHRASE_SAMPLE_RATE,
    phrasesWithFades,
    phrasesWithGaps,
} from '#/helpers/__tests__/phraseSignals';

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
        // The compressed phrases sit about 16 dB lower, so the two buffers together read wider than either.
        expect(dynamicRangeOf(source(dry), source(compress(dry)))).toBeCloseTo(23.87, 1);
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

/** A quiet vocal whose phrases end in 150 ms fades: what follows the last note sinks under -70 dBFS. */
function fadingVocal(gapSeconds = 2): Float32Array {
    return applyGain(phrasesWithFades(0.15, gapSeconds), -16);
}

function againstBaseline(changed: Float32Array, baseline: Float32Array): number | null {
    return measureDynamicRange([source(changed)], [source(baseline)]);
}

describe('the dynamic range of a change read against its baseline', () => {
    it('falls under compression with make-up gain, though each render read alone does not', () => {
        const dry = fadingVocal();
        const wet = applyGain(compress(dry), 9);

        expect(measureDynamicRange([source(dry)])).toBeCloseTo(25.12, 1);
        expect(measureDynamicRange([source(wet)])).toBeCloseTo(28.78, 1);
        expect(againstBaseline(wet, dry)).toBeCloseTo(20.85, 1);
    });

    it('stays within 0.05 dB under a plain 3 dB level cut', () => {
        const dry = fadingVocal();

        expect(againstBaseline(applyGain(dry, -3), dry)).toBeCloseTo(25.1168, 1);
        expect(Math.abs(againstBaseline(applyGain(dry, -3), dry)! - measureDynamicRange([source(dry)])!)).toBeLessThan(
            0.05
        );
    });

    it.each([
        [-75, 41.16, 22.57],
        [-65, 57.01, 38.05],
    ])('falls under compression with room noise at %d dBFS in the gaps', (noiseDbfs, before, after) => {
        const dry = phrasesWithFades(0.15, 2, noiseDbfs);

        expect(againstBaseline(dry, dry)).toBeCloseTo(before, 1);
        expect(againstBaseline(applyGain(compress(dry), 9), dry)).toBeCloseTo(after, 1);
    });

    it('matches frames buffer by buffer across several buffers', () => {
        const dry = [fadingVocal(), phrasesWithGaps(2)];
        const wet = dry.map((samples) => applyGain(compress(samples), 9));

        expect(
            measureDynamicRange(
                wet.map((samples) => source(samples)),
                dry.map((samples) => source(samples))
            )
        ).toBeCloseTo(12.48, 1);
    });

    it('reads its own frames when its length differs from the baseline', () => {
        const longer = applyGain(compress(fadingVocal(2.5)), 9);

        expect(againstBaseline(longer, fadingVocal())).toBeCloseTo(29.0, 1);
    });

    it('reads its own frames when it has a different number of buffers from the baseline', () => {
        const wet = applyGain(compress(fadingVocal()), 9);

        expect(measureDynamicRange([source(wet)], [source(fadingVocal()), source(fadingVocal())])).toBeCloseTo(
            28.78,
            1
        );
    });

    it('reads its own frames when everything moved into the gaps of the baseline', () => {
        const baseline = phrasesWithGaps(4);
        // 3.5 s later each 3 s phrase lies wholly inside a 4 s gap.
        const delay = 3.5 * PHRASE_SAMPLE_RATE;
        const moved = new Float32Array(baseline.length);
        moved.set(compress(baseline).subarray(0, baseline.length - delay), delay);

        expect(againstBaseline(moved, baseline)).toBeCloseTo(10.54, 1);
    });

    it('has no figure when the changed audio is silent', () => {
        const dry = fadingVocal();

        expect(againstBaseline(new Float32Array(dry.length), dry)).toBeNull();
    });
});
