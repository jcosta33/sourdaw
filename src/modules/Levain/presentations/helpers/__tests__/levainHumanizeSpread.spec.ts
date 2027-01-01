import { describe, expect, it } from 'vitest';

import { DEFAULT_HUMANIZE_CONFIG } from '../../../models/LevainPatch';
import { buildLevainHumanizeSpread, humanizeRandom } from '../levainHumanizeSpread';

const SIZE = { width: 732, height: 174 };
const CONFIG = {
    ...DEFAULT_HUMANIZE_CONFIG,
    amount: 0.5,
    timingMaxMs: 15,
    tuningMaxCents: 5,
    dynamicMax: 0.08,
    vibratoVarMax: 0.15,
};

describe('humanizeRandom', () => {
    it('steps as xorshift32 does and spreads the state from -1 to 1', () => {
        const next = humanizeRandom(1);

        expect(next()).toBeCloseTo((270369 / 0xffffffff) * 2 - 1, 12);
        expect(next()).toBeCloseTo((67634689 / 0xffffffff) * 2 - 1, 12);
    });
});

describe('buildLevainHumanizeSpread', () => {
    it('lets each lane stray as far as its knob times Amount', () => {
        const { lanes } = buildLevainHumanizeSpread({ ...SIZE, config: CONFIG });

        expect(lanes.map(({ name, reading }) => `${name} ${reading}`)).toEqual([
            'Timing ±7.5 ms',
            'Tuning ±2.5 ct',
            'Loudness ±4%',
            'Vibrato ±8%',
        ]);
        for (const [index, limit] of [7.5, 2.5, 4, 7.5].entries()) {
            const lane = lanes[index];
            if (!lane) {
                throw new Error(`Expected humanize lane at index ${index}`);
            }
            const reach = Math.max(...lane.errors.map(Math.abs));

            expect(lane.errors).toHaveLength(64);
            expect(reach).toBeLessThanOrEqual(limit);
            expect(reach).toBeGreaterThan(limit * 0.8);
        }
    });

    it('keeps each note its own error as the knobs turn', () => {
        const half = buildLevainHumanizeSpread({ ...SIZE, config: CONFIG });
        const full = buildLevainHumanizeSpread({ ...SIZE, config: { ...CONFIG, amount: 1 } });
        const halfLane = half.lanes[0];
        const fullError = full.lanes[0]?.errors[7];
        const halfError = halfLane?.errors[7];
        if (!halfLane || fullError === undefined || halfError === undefined) {
            throw new Error('Expected timing lane errors');
        }

        expect(fullError).toBeCloseTo(2 * halfError, 10);
        expect(new Set(halfLane.errors).size).toBe(64);
    });

    it('holds every note on the beat with Amount at nothing', () => {
        const { lanes } = buildLevainHumanizeSpread({ ...SIZE, config: { ...CONFIG, amount: 0 } });

        expect(lanes.flatMap((lane) => lane.errors).every((error) => Math.abs(error) === 0)).toBe(true);
    });
});
