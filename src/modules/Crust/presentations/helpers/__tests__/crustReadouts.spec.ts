import { describe, expect, it } from 'vitest';

import { formatLoudness, formatSignedDb, formatTarget, isTruePeakOverCeiling, overTargetDb } from '../crustReadouts';

describe('readout figures', () => {
    it.each([
        [6, '+6.0'],
        [-0.3, '−0.3'],
        [0, '0.0'],
        [-0.04, '0.0'],
    ])('writes %s dB as %s', (db, text) => {
        expect(formatSignedDb(db)).toBe(text);
    });

    it('writes a dash for silence rather than a figure', () => {
        expect(formatLoudness(-100)).toBe('—');
        expect(formatLoudness(-7.3)).toBe('−7.3');
    });

    it('writes a target as the whole number it is set as', () => {
        expect(formatTarget(-14)).toBe('−14 LUFS');
    });

    it('measures only what stands over the target', () => {
        expect(overTargetDb(-7.9, -14)).toBeCloseTo(6.1);
        expect(overTargetDb(-18, -14)).toBe(0);
    });
});

describe('isTruePeakOverCeiling', () => {
    it.each([
        // The engine's flag trips here by rounding, a hair over the ceiling.
        [-0.299975, true, -0.3, false],
        [-0.26, true, -0.3, false],
        [-0.24, true, -0.3, true],
        // Automation holds the engine's ceiling at -3, under the stored -0.3.
        [-2, true, -0.3, true],
        // Automation holds it over the stored -3, so the engine does not flag the peak.
        [-1, false, -3, false],
        [-100, false, -0.3, false],
    ])('reads %s dBTP, flagged %s, against stored %s as over: %s', (truepeakMax, truepeakExceeded, stored, isOver) => {
        expect(isTruePeakOverCeiling({ truepeakMax, truepeakExceeded }, stored)).toBe(isOver);
    });
});
