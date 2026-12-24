import { describe, expect, it } from 'vitest';

import { DEFAULT_PATCH } from '../../../models/GlutenPatch';
import { curveX, curveY, type GlutenCurveSettings, glutenOutputDb, glutenReductionDb } from '../glutenTransferCurve';

const settings = (overrides: Partial<GlutenCurveSettings>): GlutenCurveSettings => ({
    ...DEFAULT_PATCH,
    makeup: 0,
    ...overrides,
});

// The expected values are worked out by hand from the Rust laws in `crates/daw-dsp/src/gluten`.
describe('glutenReductionDb', () => {
    describe('VCA', () => {
        const vca = settings({ topology: 'vca', threshold: -20, ratio: 4, knee: 6, range: 12 });

        it.each([
            ['under the knee', -30, 0],
            ['at the knee centre', -20, -0.5625],
            ['well over the threshold', -8, -9],
            ['at the range limit', 0, -12],
        ])('reduces %s', (_case, level, reduction) => {
            expect(glutenReductionDb(level, vca)).toBeCloseTo(reduction, 6);
        });

        it('turns a hard corner when the knee is zero', () => {
            expect(glutenReductionDb(-20, { ...vca, knee: 0 })).toBeCloseTo(0, 6);
            expect(glutenReductionDb(-16, { ...vca, knee: 0 })).toBeCloseTo(-3, 6);
        });
    });

    describe('Opto', () => {
        const opto = settings({ topology: 'opto', threshold: -30, ratio: 20, knee: 30, range: 6 });

        it.each([
            ['under the threshold', -40, false, 0],
            ['half way up its ratio', -20, false, -(10 * (1 - 1 / 4.5))],
            ['at its full ratio of 6:1', 0, false, -25],
            ['half way up in Limit', -20, true, -(10 * (1 - 1 / 6.5))],
            ['at its full ratio of 10:1 in Limit', 0, true, -27],
        ])('reduces %s, hearing neither knee, range nor ratio', (_case, level, limitMode, reduction) => {
            expect(glutenReductionDb(level, { ...opto, limitMode })).toBeCloseTo(reduction, 6);
        });
    });

    describe('FET', () => {
        const fet = settings({ topology: 'fet', threshold: -20, ratio: 4, knee: 30, range: 6 });

        it.each([
            ['under the knee', -30, 0],
            ['at the centre of its own 3 dB knee', -20, -0.28125],
            ['well over the threshold', -8, -9],
        ])('reduces %s', (_case, level, reduction) => {
            expect(glutenReductionDb(level, fet)).toBeCloseTo(reduction, 6);
        });

        it('settles at 18:1 with All buttons in', () => {
            const allButtons = { ...fet, allButtons: true };

            expect(glutenReductionDb(-8, allButtons)).toBeCloseTo(-(12 * (17 / 18)), 6);
            expect(glutenReductionDb(-20, allButtons)).toBeCloseTo(-(0.5 * (17 / 18) * 0.75), 6);
        });

        it('stops at 60 dB of reduction', () => {
            expect(glutenReductionDb(10, { ...fet, threshold: -60, ratio: 20 })).toBe(-60);
        });
    });

    describe('Diode', () => {
        const diode = settings({ topology: 'diode', threshold: -30, ratio: 4, knee: 30, range: 6 });

        it.each([
            ['under the knee', -40, 0],
            ['at the centre of its own 4 dB knee', -30, -0.375],
            ['well over the threshold', -18, -9],
        ])('reduces %s', (_case, level, reduction) => {
            expect(glutenReductionDb(level, diode)).toBeCloseTo(reduction, 6);
        });

        it('keeps its ratio between 1.5 and 6', () => {
            expect(glutenReductionDb(-18, { ...diode, ratio: 20 })).toBeCloseTo(-10, 6);
            expect(glutenReductionDb(-18, { ...diode, ratio: 1 })).toBeCloseTo(-4, 6);
        });

        it('adds the limiter at -3 dB after the compressor section', () => {
            expect(glutenReductionDb(6, { ...diode, threshold: -6, ratio: 2 })).toBeCloseTo(-6 - 2.85, 6);
            expect(glutenReductionDb(-3, { ...diode, threshold: 0 })).toBeCloseTo(-0.11875, 6);
        });

        it('stops the compressor section at 40 dB of reduction', () => {
            expect(glutenReductionDb(0, { ...diode, threshold: -60, ratio: 6 })).toBe(-40);
        });
    });
});

describe('glutenOutputDb', () => {
    const vca = settings({ topology: 'vca', threshold: -20, ratio: 4, knee: 6, range: 12 });

    it('adds the makeup gain to the compressed level', () => {
        expect(glutenOutputDb(-8, { ...vca, makeup: 6 })).toBeCloseTo(-11, 6);
    });

    it('stays inside the curve', () => {
        expect(glutenOutputDb(-30, { ...vca, makeup: 40 })).toBe(0);
        expect(glutenOutputDb(-55, { ...vca, makeup: -12 })).toBe(-60);
    });
});

// The expected gains are the engine's: `effective_makeup` in `engine.rs`.
describe('Auto gain', () => {
    const auto = settings({ autoMakeup: true });
    const gainAt = (level: number, overrides: Partial<GlutenCurveSettings>): number =>
        glutenOutputDb(level, { ...auto, ...overrides }) -
        glutenOutputDb(level, { ...auto, ...overrides, autoMakeup: false });

    it.each<[string, Partial<GlutenCurveSettings>, number]>([
        ['VCA at its defaults', {}, 6.75],
        ['VCA at -60 dB and 20:1', { threshold: -60, ratio: 20 }, 28.5],
        ['Opto at its defaults', { topology: 'opto' }, 3.94],
        ['Opto in Limit', { topology: 'opto', limitMode: true }, 4.12],
        ['FET at -20 dB and 8:1', { topology: 'fet', threshold: -20, ratio: 8 }, 8.75],
        ['FET with All buttons, from the knob', { topology: 'fet', threshold: -20, ratio: 8, allButtons: true }, 8.75],
        ['Diode at -16 dB and 2:1', { topology: 'diode', threshold: -16, ratio: 2 }, 4],
        ['Diode, whose ratio stops at 6:1', { topology: 'diode', threshold: -12, ratio: 20 }, 5],
    ])('adds the gain the engine adds for %s', (_case, overrides, gain) => {
        expect(gainAt(-30, overrides)).toBeCloseTo(gain, 2);
    });

    it('adds to Makeup rather than replacing it', () => {
        expect(glutenOutputDb(-30, { ...auto, makeup: 3 })).toBeCloseTo(-30 + 3 + 6.75, 6);
    });

    it('adds nothing when it is off', () => {
        expect(glutenOutputDb(-30, { ...auto, autoMakeup: false })).toBe(-30);
    });
});

describe('curve geometry', () => {
    it('spans -60 to 0 dB edge to edge on both axes', () => {
        expect([curveX(-60), curveX(-30), curveX(0)]).toEqual([0, 181, 362]);
        expect([curveY(-60), curveY(-30), curveY(0)]).toEqual([362, 181, 0]);
    });
});
