import { describe, expect, it } from 'vitest';

import { fermenterFilterResponse, filterLevels, type FermenterFilterSetting } from '../FermenterFilterResponse';
import { FILTER_MODEL } from '../FermenterFilterType';
import { diodeBehaviour } from '../FermenterLadderGain';

// Measured by `crates/daw-dsp/tests/fermenter_filter_model.rs` from the engine's own filters and voice.
import fixture from './fixtures/fermenterFilterEngine.json';

/** What the response may differ by where the engine is above -60 dB. */
const TOLERANCE_DB = 0.1;

/**
 * Below -60 dB a thousandth of the input is left, and the engine reaches it by subtracting values that nearly
 * cancel in single precision (a high pass far below its cutoff), so its rounding is a larger share of it.
 */
const QUIET_TOLERANCE_DB = 0.25;

/** Below this the engine's measurement is rounding noise alone; the calculation only has to be silent too. */
const NOISE_DB = -100;

/**
 * How far the calculated peak may stand from the frequency a ladder rings at while it grows just past its
 * threshold. The levels are worked out at 98% of the critical feedback, which pulls the peak up to 1% down.
 * Far past the threshold, where the voice drives the diode ladder, the engine rings elsewhere.
 */
const PEAK_TOLERANCE = 0.015;

/** A fine grid from 10 Hz to just below half the sample rate, for finding where the peak stands. */
const PEAK_GRID = Array.from({ length: 20_000 }, (_, at) => 10 * (23_990 / 10) ** (at / 19_999));

/** The voice sends no resonance below 0.5; the diode ladder's settling settings lie below it. */
function calculated(setting: FermenterFilterSetting, frequencies: readonly number[]) {
    if (setting.filterModel === FILTER_MODEL.diode && setting.filterResonance < 0.5) {
        return filterLevels(diodeBehaviour(setting.filterCutoff, setting.filterResonance), frequencies);
    }
    return fermenterFilterResponse(setting, frequencies);
}

/** The largest distance from the engine's levels, each as a share of the tolerance at that level. */
function furthest(levels: Float32Array, engine: readonly number[]): number {
    return engine.reduce((worst, expected, point) => {
        if (expected < NOISE_DB) {
            return Math.max(worst, levels[point]! < NOISE_DB + 1 ? 0 : Infinity);
        }
        const tolerance = expected > -60 ? TOLERANCE_DB : QUIET_TOLERANCE_DB;
        return Math.max(worst, Math.abs(levels[point]! - expected) / tolerance);
    }, 0);
}

/** The calculated levels of a setting where the engine settles, which only the response state may give. */
function settledLevels(setting: FermenterFilterSetting, frequencies: readonly number[]): Float32Array {
    const response = calculated(setting, frequencies);
    if (response.kind !== 'response') {
        throw new Error(`the engine settles here, but the calculation says ${response.kind}`);
    }
    return response.levels;
}

describe('the calculated filter response against the sound engine', () => {
    it.each(fixture.responses)('$name', ({ setting, levels }) => {
        const calculatedLevels = settledLevels(setting, fixture.frequencies);

        expect(levels).toHaveLength(fixture.frequencies.length);
        expect(furthest(calculatedLevels, levels)).toBeLessThanOrEqual(1);
    });

    it.each(fixture.voices)('through a voice: $name', ({ setting, frequencies, levels }) => {
        const calculatedLevels = settledLevels(setting, frequencies);

        expect(levels).toHaveLength(frequencies.length);
        expect(furthest(calculatedLevels, levels)).toBeLessThanOrEqual(1);
    });
});

describe('the calculated ladder states against the sound engine', () => {
    it.each(fixture.states)(
        'model $filterModel at $filterCutoff Hz, resonance $filterResonance: rings on $ringsOn',
        ({ ringsOn, ...setting }) => {
            expect(calculated(setting, []).kind !== 'response').toBe(ringsOn);
        }
    );

    it.each(fixture.ringing)(
        'model $filterModel at $filterCutoff Hz peaks where the engine starts to ring, $frequency Hz',
        ({ frequency, ...setting }) => {
            const response = calculated(setting, PEAK_GRID);
            if (response.kind !== 'selfOscillating') {
                throw new Error(`the engine rings here, but the calculation says ${response.kind}`);
            }

            let peak = 0;
            for (const [at, level] of response.levels.entries()) {
                if (level > response.levels[peak]!) {
                    peak = at;
                }
            }

            expect(Math.abs(PEAK_GRID[peak]! / frequency - 1)).toBeLessThan(PEAK_TOLERANCE);
        }
    );
});
