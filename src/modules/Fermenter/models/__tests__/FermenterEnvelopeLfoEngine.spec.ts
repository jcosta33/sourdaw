/**
 * The envelope and LFO shapes against the engine's own readings, which
 * `crates/daw-dsp/tests/fermenter_envelope_lfo.rs` writes.
 */
import { describe, expect, it } from 'vitest';

import { attackLevel, decayLevel, releaseLevel } from '../FermenterEnvelopeShape';
import { lfoValue } from '../FermenterLfoWave';

import engine from './fixtures/fermenterEnvelopeLfo.json';

/** The engine ends a stage within a thousandth of its goal, and steps in 32 bits. */
const LEVEL_TOLERANCE = 0.003;

describe('the envelope shape the engine plays', () => {
    it.each(engine.envelopes)('has the attack of $attack s', ({ attackLevels }) => {
        expect(attackLevels).toHaveLength(16);
        for (const { share, level } of attackLevels) {
            expect(Math.abs(attackLevel(share) - level), `at ${share}`).toBeLessThan(LEVEL_TOLERANCE);
        }
    });

    it.each(engine.envelopes)('has the decay of $decay s towards $sustain', ({ sustain, decayLevels }) => {
        expect(decayLevels).toHaveLength(16);
        for (const { share, level } of decayLevels) {
            expect(Math.abs(decayLevel(share, sustain) - level), `at ${share}`).toBeLessThan(LEVEL_TOLERANCE);
        }
    });

    it.each(engine.envelopes)('has the release of $release s from $sustain', ({ sustain, releaseLevels }) => {
        expect(releaseLevels).toHaveLength(16);
        for (const { share, level } of releaseLevels) {
            expect(Math.abs(releaseLevel(share, sustain) - level), `at ${share}`).toBeLessThan(LEVEL_TOLERANCE);
        }
    });
});

describe('the LFO wave the engine plays', () => {
    it('covers the four shapes', () => {
        expect(engine.lfo.map(({ shape }) => shape)).toEqual([0, 1, 2, 3]);
    });

    it.each(engine.lfo)('has shape $shape over a cycle and at rest', ({ shape, values, atRest }) => {
        expect(values).toHaveLength(16);
        for (const { phase, value } of values) {
            expect(lfoValue(shape, phase), `at ${phase}`).toBeCloseTo(value, 5);
        }
        expect(lfoValue(shape, 0)).toBeCloseTo(atRest, 5);
    });
});
