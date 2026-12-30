import { describe, expect, it } from 'vitest';

import { DEFAULT_PATCH, type FermenterPatch } from '../FermenterPatch';
import { warpShape } from '../FermenterWarp';
import { fermenterWaveLines } from '../FermenterWaveLines';

const WAVETABLE = 0;
const ANALOG = 1;
const FM = 2;
const ADDITIVE = 5;
const SYNC = 1;
const QUANTIZE = 2;
const SQUEEZE = 3;
const FORMANT = 5;

/** Cycles of the 110 Hz reference note per sample at 48 kHz. */
const STEP = 110 / 48_000;

/** One operator alone: the algorithm with no routing, the other three carriers silenced. */
const SINGLE_SINE_FM = {
    oscEngine: FM,
    fmAlgorithm: 3,
    fmLevel1: 0.4,
    fmLevel2: 0,
    fmLevel3: 0,
    fmLevel4: 0,
} satisfies Partial<FermenterPatch>;

function linesOf(overrides: Partial<FermenterPatch>): readonly Float32Array[] {
    const result = fermenterWaveLines({ ...DEFAULT_PATCH, ...overrides });
    if (result.kind !== 'calculated') {
        throw new Error(`engine ${String(overrides.oscEngine)} gave no calculated lines`);
    }
    return result.lines;
}

function largestDifference(left: ArrayLike<number>, right: ArrayLike<number>): number {
    expect(left.length).toBe(right.length);
    return Math.max(...Array.from(left, (value, index) => Math.abs(value - right[index]!)));
}

function peakOf(line: Float32Array): number {
    return Math.max(...Array.from(line, Math.abs));
}

describe('fermenterWaveLines', () => {
    it('gives fifteen lines of two periods each', () => {
        const lines = linesOf({ oscEngine: WAVETABLE });

        expect(lines).toHaveLength(15);
        expect(lines.map((line) => line.length)).toEqual(Array.from({ length: 15 }, () => 873));
    });

    it.each([3, 4, 6])('says that engine %i has to be shown from real output', (oscEngine) => {
        expect(fermenterWaveLines({ ...DEFAULT_PATCH, oscEngine })).toEqual({ kind: 'realOutput' });
    });

    it('reads the wavetable sine from one step past note start', () => {
        const back = linesOf({ oscEngine: WAVETABLE, oscWaveform: 0 })[0]!;
        const expected = Array.from({ length: back.length }, (_, index) => Math.sin(2 * Math.PI * (index + 1) * STEP));
        const mean = expected.reduce((sum, value) => sum + value, 0) / expected.length;

        // The oscillator accumulates its phase in single precision, which drifts a little from the exact one.
        expect(
            largestDifference(
                back,
                expected.map((value) => value - mean)
            )
        ).toBeLessThan(1e-4);
    });

    it('draws the analog saw and square away from their corrected edges', () => {
        const saw = linesOf({ oscEngine: ANALOG, oscWaveform: 1 })[0]!;
        const square = linesOf({ oscEngine: ANALOG, oscWaveform: 2, pulseWidth: 0.5 })[0]!;

        // Both samples are inside one straight ramp, so the mean cancels out of their difference.
        expect(saw[300]! - saw[200]!).toBeCloseTo(100 * 2 * STEP, 5);
        // The square's own mean lifts one side past 1, so the common scale trims the step a little.
        expect(square[100]! - square[300]!).toBeCloseTo(2, 2);
    });

    it('plays the wavetable shape, without pulse width, for Analog with unison', () => {
        const analog = linesOf({ oscEngine: ANALOG, oscWaveform: 2, pulseWidth: 0.1, unisonVoices: 3 });
        const wavetable = linesOf({ oscEngine: WAVETABLE, oscWaveform: 2 });

        expect(largestDifference(analog[0]!, wavetable[0]!)).toBe(0);
    });

    it('keeps the analog shape while the stored unison count truncates to one voice', () => {
        const fractional = linesOf({ oscEngine: ANALOG, oscWaveform: 2, pulseWidth: 0.1, unisonVoices: 1.9 });
        const single = linesOf({ oscEngine: ANALOG, oscWaveform: 2, pulseWidth: 0.1, unisonVoices: 1 });

        expect(largestDifference(fractional[0]!, single[0]!)).toBe(0);
    });

    it('reads an FM operator before it advances', () => {
        const back = linesOf(SINGLE_SINE_FM)[0]!;
        const expected = Array.from({ length: back.length }, (_, index) => 0.4 * Math.sin(2 * Math.PI * index * STEP));
        const mean = expected.reduce((sum, value) => sum + value, 0) / expected.length;

        expect(
            largestDifference(
                back,
                expected.map((value) => value - mean)
            )
        ).toBeLessThan(1e-4);
    });

    it('draws one additive partial as a sine', () => {
        const back = linesOf({ oscEngine: ADDITIVE, additivePartials: 1 })[0]!;

        expect(back[109]! - back[0]!).toBeCloseTo(Math.sin(2 * Math.PI * 109 * STEP), 4);
    });

    it('draws every line alike while the warp is off', () => {
        const lines = linesOf({ oscEngine: WAVETABLE, warpMode: 0, warpAmount: 0.8 });

        for (const line of lines) {
            expect(largestDifference(line, lines[0]!)).toBe(0);
        }
    });

    it.each([
        { engine: 'FM', patch: SINGLE_SINE_FM },
        { engine: 'Additive', patch: { oscEngine: ADDITIVE, additivePartials: 1, warpAmount: 0 } },
        {
            engine: 'Analog with unison',
            patch: { oscEngine: ANALOG, oscWaveform: 0, unisonVoices: 2 },
        },
    ])('lets Sync only fade $engine, because its warp phase stands still', ({ patch }) => {
        const lines = linesOf({ ...patch, warpMode: SYNC, warpAmount: 0.42 });

        expect(
            largestDifference(
                lines[14]!,
                lines[0]!.map((value) => value * (1 - 0.42))
            )
        ).toBeLessThan(1e-5);
    });

    it('raises the warp amount evenly from the back line to the front line', () => {
        const lines = linesOf({ ...SINGLE_SINE_FM, warpMode: FORMANT, warpAmount: 0.8 });

        // With the phase standing still Formant is a gain of 1 + amount / 2.
        for (const [index, line] of lines.entries()) {
            const gain = 1 + (0.8 * index) / 14 / 2;
            expect(
                largestDifference(
                    line,
                    lines[0]!.map((value) => value * gain)
                )
            ).toBeLessThan(1e-5);
        }
    });

    it('centres each line on its own mean', () => {
        const lines = linesOf({ oscEngine: WAVETABLE, oscWaveform: 0, warpMode: SQUEEZE, warpAmount: 1 });

        for (const line of lines) {
            expect(line.reduce((sum, value) => sum + value, 0) / line.length).toBeCloseTo(0, 5);
        }
    });

    it('scales all lines by the tallest one', () => {
        const lines = linesOf({
            oscEngine: FM,
            fmAlgorithm: 3,
            fmRatio2: 1,
            fmRatio3: 1,
            fmRatio4: 1,
            fmLevel2: 1,
            fmLevel3: 1,
            fmLevel4: 1,
            warpMode: FORMANT,
            warpAmount: 1,
        });

        expect(peakOf(lines[14]!)).toBeCloseTo(1, 5);
        expect(peakOf(lines[0]!)).toBeCloseTo(1 / 1.5, 3);
    });

    it('leaves a quiet shape small', () => {
        const back = linesOf(SINGLE_SINE_FM)[0]!;

        expect(peakOf(back)).toBeCloseTo(0.4, 2);
    });
});

describe('warpShape', () => {
    const phases = new Float32Array(4);

    it('advances the Quantize hold twice for every sample', () => {
        // A hold of four calls: the second sample's right call is the first to take a value.
        const held = warpShape(Float32Array.of(0.5, 0.5, 0.5, 0.5), phases, QUANTIZE, 3 / 31);

        expect(held[0]).toBe(0);
        expect(held[1]).toBeCloseTo(0.25, 4);
        expect(held[2]).toBeCloseTo(0.5, 4);
    });

    it.each([0, 0.0005, 0.001])('leaves the sample alone at amount %f', (amount) => {
        const warped = warpShape(Float32Array.of(0.25), phases, SQUEEZE, amount);

        expect(warped[0]).toBe(0.25);
    });

    it('warps from just above the threshold', () => {
        const warped = warpShape(Float32Array.of(0.25), phases, SQUEEZE, 0.0011);

        expect(warped[0]).toBeLessThan(-0.5);
    });
});
