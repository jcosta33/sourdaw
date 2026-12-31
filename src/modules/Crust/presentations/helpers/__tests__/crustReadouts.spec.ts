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
        // The engine's own flag trips here, a hair over the ceiling.
        [-0.299975, false],
        [-0.26, false],
        [-0.24, true],
        [-100, false],
    ])('reads %s dBTP against -0.3 as over: %s', (truePeak, isOver) => {
        expect(isTruePeakOverCeiling(truePeak, -0.3)).toBe(isOver);
    });
});
