import { describe, expect, it } from 'vitest';

import { type FermenterEffectValues } from '../FermenterEffectChain';
import { eqLevelDb } from '../FermenterEqResponse';
import { DEFAULT_PATCH } from '../FermenterPatch';

// Measured by `crates/daw-dsp/tests/fermenter_eq_model.rs` from the engine's own EQ.
import fixture from './fixtures/fermenterEqEngine.json';

describe('the EQ picture against the sound engine', () => {
    it.each(fixture.cases)('bands $bands', ({ bands, frequencies, levelsDb }) => {
        const [low, mid, high] = bands;
        const values: FermenterEffectValues = {
            ...DEFAULT_PATCH,
            eqLowFreq: low!.frequency,
            eqLowGain: low!.gain,
            eqLowQ: low!.q,
            eqMidFreq: mid!.frequency,
            eqMidGain: mid!.gain,
            eqMidQ: mid!.q,
            eqHighFreq: high!.frequency,
            eqHighGain: high!.gain,
            eqHighQ: high!.q,
        };

        const calculated = frequencies.map((frequency) => eqLevelDb(frequency, values));

        expect(calculated).toHaveLength(levelsDb.length);
        for (const [at, measured] of levelsDb.entries()) {
            expect(Math.abs(calculated[at]! - measured), `${frequencies[at] ?? ''} Hz`).toBeLessThan(0.1);
        }
    });
});
