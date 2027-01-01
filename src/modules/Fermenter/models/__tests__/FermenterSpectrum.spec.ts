import { describe, expect, it } from 'vitest';

import {
    ANALYSER_LEVEL_CORRECTION_DB,
    correctAnalyserLevels,
    spectrumAxis,
    spectrumAxisShare,
    spectrumHasSound,
} from '../FermenterSpectrum';

/*
 * What an AnalyserNode reads for a full-scale sine, from the Web Audio specification:
 *   window    w[n] = a0 - a1 cos(2 pi n / N) + a2 cos(4 pi n / N), with a0 = 0.42, a1 = 0.5, a2 = 0.08
 *   transform X[k] = (1 / N) sum x[n] w[n] e^(-2 pi i k n / N)
 *   reading   20 log10 |X[k]|
 * A sine of amplitude 1 on step k is two complex tones of amplitude 1/2, so at that step only the window's
 * mean is left: |X[k]| = (1 / N) (1 / 2) (a0 N) = a0 / 2 = 0.21. The cosine terms sum to zero over N.
 */
const FULL_SCALE_READING_DB = 20 * Math.log10(0.21);

/** A reading per step up to half of 48 kHz, silent except at one step. */
function levelsWith(step: number, level: number): Float32Array {
    const levels = new Float32Array(4096).fill(-Infinity);
    levels[step] = level;
    return levels;
}

describe('correctAnalyserLevels', () => {
    it('reads a full-scale sine as 0 dB', () => {
        const levels = Float32Array.of(FULL_SCALE_READING_DB, FULL_SCALE_READING_DB - 20, -Infinity);

        correctAnalyserLevels(levels);

        expect(levels[0]).toBeCloseTo(0, 4);
        expect(levels[1]).toBeCloseTo(-20, 4);
        expect(levels[2]).toBe(-Infinity);
        expect(ANALYSER_LEVEL_CORRECTION_DB).toBeCloseTo(13.556, 3);
    });
});

describe('spectrumHasSound', () => {
    // Steps are 48000 / 8192 = 5.86 Hz apart.
    it('finds a level above the bottom of the scale on the axis', () => {
        expect(spectrumHasSound(levelsWith(100, -89), 48_000)).toBe(true);
        expect(spectrumHasSound(levelsWith(100, -90), 48_000)).toBe(false);
    });

    it('does not count what lies below 20 Hz or above 20 kHz, which the picture leaves out', () => {
        expect(spectrumHasSound(levelsWith(3, 0), 48_000)).toBe(false);
        expect(spectrumHasSound(levelsWith(4, 0), 48_000)).toBe(true);
        expect(spectrumHasSound(levelsWith(3414, 0), 48_000)).toBe(false);
    });
});

describe('spectrumAxis', () => {
    it('runs from 20 Hz to 20 kHz at 48 kHz', () => {
        expect(spectrumAxis(48_000)).toEqual({ lowestHz: 20, highestHz: 20_000 });
    });

    it('starts at the first step where that is above 20 Hz, and stops at half the sample rate', () => {
        expect(spectrumAxis(192_000).lowestHz).toBeCloseTo(23.4375, 6);
        expect(spectrumAxis(32_000).highestHz).toBe(16_000);
    });

    it('places frequencies by their ratio', () => {
        const axis = { lowestHz: 100, highestHz: 10_000 };

        expect(spectrumAxisShare(100, axis)).toBe(0);
        expect(spectrumAxisShare(1000, axis)).toBeCloseTo(0.5, 10);
        expect(spectrumAxisShare(10_000, axis)).toBe(1);
    });
});
