import { describe, expect, it } from 'vitest';

import { type FermenterEffectValues } from '../FermenterEffectChain';
import { eqLevelDb } from '../FermenterEqResponse';
import { DEFAULT_PATCH } from '../FermenterPatch';

const values = (overrides: Partial<FermenterEffectValues>): FermenterEffectValues => ({
    ...DEFAULT_PATCH,
    ...overrides,
});

describe('the EQ response', () => {
    it.each(['eqLow', 'eqMid', 'eqHigh'] as const)('makes %s a bell, at its gain only around its centre', (band) => {
        // A centre no band starts on, so that a band reading another's frequency is seen.
        const set = values({ [`${band}Freq`]: 500, [`${band}Gain`]: 12, [`${band}Q`]: 4 });

        expect(eqLevelDb(500, set)).toBeCloseTo(12, 6);
        expect(Math.abs(eqLevelDb(20, set))).toBeLessThan(0.1);
        expect(Math.abs(eqLevelDb(20_000, set))).toBeLessThan(0.1);
    });

    it('adds the bands up in dB', () => {
        const set = values({ eqLowFreq: 200, eqLowGain: 6, eqMidFreq: 200, eqMidGain: -2 });

        expect(eqLevelDb(200, set)).toBeCloseTo(4, 6);
    });

    it('leaves out a band the engine skips, up to 0.1 dB either way', () => {
        expect(eqLevelDb(1000, values({ eqMidGain: 0.1 }))).toBe(0);
        expect(eqLevelDb(1000, values({ eqMidGain: -0.1 }))).toBe(0);
        expect(eqLevelDb(1000, values({ eqMidGain: 0.11 }))).toBeCloseTo(0.11, 6);
    });

    it('holds frequency, gain and Q to the engine’s clamps', () => {
        const beyond = values({ eqMidFreq: 30_000, eqMidGain: 40, eqMidQ: 50 });
        const held = values({ eqMidFreq: 20_000, eqMidGain: 24, eqMidQ: 20 });
        const under = values({ eqMidFreq: 5, eqMidGain: -40, eqMidQ: 0.01 });
        const floor = values({ eqMidFreq: 20, eqMidGain: -24, eqMidQ: 0.1 });

        expect(eqLevelDb(19_000, beyond)).toBe(eqLevelDb(19_000, held));
        expect(eqLevelDb(30, under)).toBe(eqLevelDb(30, floor));
    });
});
