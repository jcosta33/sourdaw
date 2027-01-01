import { describe, expect, it } from 'vitest';

import { DEFAULT_EXPRESSION_CONFIG } from '../../../models/LevainPatch';
import { buildLevainVibratoTrace, vibratoCents, vibratoSetting } from '../levainVibratoTrace';

const EXPRESSION = {
    ...DEFAULT_EXPRESSION_CONFIG,
    vibratoDepthMax: 40,
    vibratoRateMin: 4,
    vibratoRateMax: 7,
    vibratoOnsetDelay: 0.2,
};

describe('vibratoSetting', () => {
    it('takes depth from nothing to Depth and rate from Slowest to Fastest', () => {
        expect(vibratoSetting(0, EXPRESSION)).toEqual({ depthCents: 0, rateHz: 4 });
        expect(vibratoSetting(1, EXPRESSION)).toEqual({ depthCents: 40, rateHz: 7 });
        expect(vibratoSetting(0.35, EXPRESSION).depthCents).toBeCloseTo(14, 10);
        expect(vibratoSetting(0.35, EXPRESSION).rateHz).toBeCloseTo(5.05, 10);
    });
});

describe('vibratoCents', () => {
    const setting = { depthCents: 20, rateHz: 5 };

    it('swings a sine of the rate and depth once it has faded in', () => {
        expect(vibratoCents(0.05, setting, 0)).toBeCloseTo(20, 10);
        expect(vibratoCents(0.15, setting, 0)).toBeCloseTo(-20, 10);
        expect(vibratoCents(1.05, setting, 0.2)).toBeCloseTo(20, 10);
    });

    it('grows in a straight line over the fade-in', () => {
        expect(vibratoCents(0.05, setting, 0.2)).toBeCloseTo(5, 10);
        expect(vibratoCents(0.15, setting, 0.2)).toBeCloseTo(-15, 10);
    });

    it('holds the note still below a tenth of a cent', () => {
        expect(vibratoCents(0.05, { depthCents: 0.09, rateHz: 5 }, 0)).toBe(0);
        expect(vibratoCents(0.05, { depthCents: 20, rateHz: 0 }, 0)).toBe(0);
    });
});

describe('buildLevainVibratoTrace', () => {
    const trace = buildLevainVibratoTrace({ width: 732, height: 174, knob: 0.35, expression: EXPRESSION });

    it('shades the reach of the knob at the top, opening over the fade-in', () => {
        // 0.2 s of 3 s across 672 units, and 40 of the 50 cents from the middle at 90 to the top at 32.
        const segment = trace.range.split(' L ')[1];
        if (!segment) {
            throw new Error('Expected fade-in segment in vibrato range path');
        }
        const [fadedIn, reach] = segment.split(' ').map(Number);

        expect(fadedIn).toBeCloseTo(88.8, 6);
        expect(reach).toBeCloseTo(43.6, 6);
    });

    it('draws the current wave inside the full one', () => {
        const heights = (path: string): number[] =>
            path
                .slice(2)
                .split(' L ')
                .map((point) => Number(point.split(' ')[1]));

        expect(Math.min(...heights(trace.fullWave))).toBeCloseTo(43.6, 1);
        // 14 of the 50 cents.
        expect(Math.min(...heights(trace.currentWave))).toBeCloseTo(73.8, 1);
    });
});
