import { describe, expect, it } from 'vitest';

import { fermenterOscillatorShape } from '../FermenterOscillatorShape';
import { DEFAULT_PATCH } from '../FermenterPatch';
import { warpShape } from '../FermenterWarp';

// Written by `crates/daw-dsp/tests/fermenter_wave_model.rs` from the engine's own oscillators and warp.
import fixture from './fixtures/fermenterWaveEngine.json';

/**
 * The engine works in single precision, whose step at 1 is 6e-8. This calculation rounds where the engine
 * rounds, but takes sines from another library, so a sine can differ in its last bit. A wavetable sums 256 of
 * them, a fold magnifies the difference by up to five, and FM passes it through three modulators. The fixture
 * holds six decimals. A shape shifted by one sample, a missing normalisation or a wrong harmonic is off by
 * 1e-4 or far more.
 */
const TOLERANCE = 2e-5;

describe('the calculated shapes against the sound engine', () => {
    it.each(fixture.cases)('$name', ({ patch, signal }) => {
        const settings = { ...DEFAULT_PATCH, ...patch };
        const shape = fermenterOscillatorShape(settings);
        if (shape.kind !== 'calculated') {
            throw new Error('the engine renders this case, so it has to be calculated here');
        }

        const warped = warpShape(shape.samples, shape.warpPhases, settings.warpMode, settings.warpAmount);
        const expected = fixture.signals[signal]!;
        const worst = fixture.indices.reduce(
            (largest, sample, point) => Math.max(largest, Math.abs(warped[sample]! - expected[point]!)),
            0
        );

        expect(expected).toHaveLength(fixture.indices.length);
        expect(worst).toBeLessThan(TOLERANCE);
    });
});
