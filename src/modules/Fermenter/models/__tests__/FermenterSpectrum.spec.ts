import { describe, expect, it } from 'vitest';

import {
    OUTPUT_PIECE_SAMPLES,
    spectrumAxis,
    spectrumAxisShare,
    spectrumHasSound,
    spectrumLevels,
} from '../FermenterSpectrum';

/** A sine that takes `cycles` whole turns in one piece, so it stands exactly on that frequency step. */
function sine(cycles: number, amplitude = 1, phase = 0): Float32Array {
    return Float32Array.from(
        { length: OUTPUT_PIECE_SAMPLES },
        (_, index) => amplitude * Math.sin((2 * Math.PI * cycles * index) / OUTPUT_PIECE_SAMPLES + phase)
    );
}

const loudestStep = (levels: Float32Array) => levels.indexOf(Math.max(...levels));

describe('spectrumLevels', () => {
    it.each([2, 8, 27, 53])('reads a full-scale sine of %i turns as 0 dB on its own step', (cycles) => {
        const levels = spectrumLevels(sine(cycles));

        expect(levels).toHaveLength(OUTPUT_PIECE_SAMPLES / 2 + 1);
        expect(loudestStep(levels)).toBe(cycles);
        expect(levels[cycles]).toBeCloseTo(0, 3);
    });

    it('spreads a sine to the step on each side at half the amplitude and nowhere else', () => {
        const levels = spectrumLevels(sine(8, 1, 1.1));

        expect(levels[7]).toBeCloseTo(-6.02, 2);
        expect(levels[9]).toBeCloseTo(-6.02, 2);
        for (const [step, level] of levels.entries()) {
            if (step < 7 || step > 9) {
                expect(level, `step ${step}`).toBeLessThan(-100);
            }
        }
    });

    it('keeps the level absolute, so a tenth of the amplitude reads 20 dB lower', () => {
        expect(spectrumLevels(sine(8, 0.1))[8]).toBeCloseTo(-20, 3);
    });

    it('reads two sines at once each at its own level', () => {
        const loud = sine(10, 0.5);
        const quiet = sine(40, 0.05);
        const levels = spectrumLevels(loud.map((sample, index) => sample + quiet[index]!));

        expect(levels[10]).toBeCloseTo(-6.02, 2);
        expect(levels[40]).toBeCloseTo(-26.02, 2);
    });

    it.each([
        ['0 Hz', new Float32Array(OUTPUT_PIECE_SAMPLES).fill(1), 0],
        [
            'half the sample rate',
            Float32Array.from({ length: OUTPUT_PIECE_SAMPLES }, (_, index) => (index % 2 === 0 ? 1 : -1)),
            OUTPUT_PIECE_SAMPLES / 2,
        ],
    ])('reads full scale at %s as 0 dB, with no mirror image to add', (_name, samples, step) => {
        expect(spectrumLevels(samples)[step]).toBeCloseTo(0, 3);
    });

    it.each([0, 1, 100])('refuses %i samples', (length) => {
        expect(() => spectrumLevels(new Float32Array(length))).toThrow(RangeError);
    });
});

describe('spectrumHasSound', () => {
    it('finds none in silence or below the bottom of the scale', () => {
        expect(spectrumHasSound(spectrumLevels(new Float32Array(OUTPUT_PIECE_SAMPLES)))).toBe(false);
        expect(spectrumHasSound(spectrumLevels(sine(8, 0.00001)))).toBe(false);
    });

    it('finds a quiet sine that is still on the scale', () => {
        expect(spectrumHasSound(spectrumLevels(sine(8, 0.0001)))).toBe(true);
    });
});

describe('spectrumAxis', () => {
    it('runs from the first frequency step to 20 kHz at 48 kHz', () => {
        expect(spectrumAxis(48_000)).toEqual({ lowestHz: 375, highestHz: 20_000 });
    });

    it('stops at half the sample rate where that is lower', () => {
        expect(spectrumAxis(32_000)).toEqual({ lowestHz: 250, highestHz: 16_000 });
    });

    it('places frequencies by their ratio', () => {
        const axis = { lowestHz: 100, highestHz: 10_000 };

        expect(spectrumAxisShare(100, axis)).toBe(0);
        expect(spectrumAxisShare(1000, axis)).toBeCloseTo(0.5, 10);
        expect(spectrumAxisShare(10_000, axis)).toBe(1);
    });
});
