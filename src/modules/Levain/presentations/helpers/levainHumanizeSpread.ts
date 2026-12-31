import { type HumanizeConfig } from '../../models/LevainPatch';

const NOTES = 64;
const LEFT = 82;
const SIDE_ROOM = 74;
const EDGE = 10;
const LANE_GAP = 5;
const BAR = 6;
/** The example's seed and how many numbers it skips. They stand for no notes of any song. */
const SEED = 0x2f6e2b1;
const SKIPPED = 20;

/** The engine's kind of generator, xorshift32: each call gives the next number from -1 to 1. */
export function humanizeRandom(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state ^ (state << 13)) >>> 0;
        state = (state ^ (state >>> 17)) >>> 0;
        state = (state ^ (state << 5)) >>> 0;
        return (state / 0xffffffff) * 2 - 1;
    };
}

type LaneSpec = {
    name: string;
    /** The knob's value and the most it can be set to, in the lane's unit. */
    most: number;
    range: number;
    unit: ' ms' | ' ct' | '%';
    digits: number;
};

function laneSpecs({ timingMaxMs, tuningMaxCents, dynamicMax, vibratoVarMax }: HumanizeConfig): LaneSpec[] {
    return [
        { name: 'Timing', most: timingMaxMs, range: 25, unit: ' ms', digits: 1 },
        { name: 'Tuning', most: tuningMaxCents, range: 10, unit: ' ct', digits: 1 },
        { name: 'Loudness', most: dynamicMax * 100, range: 15, unit: '%', digits: 0 },
        { name: 'Vibrato', most: vibratoVarMax * 100, range: 30, unit: '%', digits: 0 },
    ];
}

function exampleDraws(lanes: number): number[][] {
    const next = humanizeRandom(SEED);
    for (let skipped = 0; skipped < SKIPPED; skipped += 1) {
        next();
    }
    return Array.from({ length: NOTES }, () => Array.from({ length: lanes }, () => next()));
}

/**
 * How far 64 example notes stray. Each note's error is one draw times the knob times Amount; a lane spans the
 * knob's whole range, and its band what Amount lets through.
 */
export function buildLevainHumanizeSpread({
    width,
    height,
    config,
}: {
    width: number;
    height: number;
    config: HumanizeConfig;
}) {
    const specs = laneSpecs(config);
    const draws = exampleDraws(specs.length);
    const left = LEFT;
    const right = width - SIDE_ROOM;
    const laneHeight = (height - 2 * EDGE) / specs.length;
    const half = (laneHeight - LANE_GAP) / 2;
    const step = (right - left) / NOTES;

    const lanes = specs.map(({ name, most, range, unit, digits }, index) => {
        const middle = EDGE + laneHeight * (index + 0.5);
        const limit = most * config.amount;
        const rise = (value: number): number => (value / range) * half;
        const errors = draws.map((note) => note[index] * limit);
        const bars = errors.map((error, note) => {
            const x = (left + (note + 0.5) * step).toFixed(1);
            return `M ${x} ${middle} V ${(middle - rise(error)).toFixed(1)}`;
        });
        const block = (reach: number): string =>
            `M ${left} ${middle - reach} H ${right} V ${middle + reach} H ${left} Z`;

        return {
            name,
            middle,
            errors,
            reading: `±${limit.toFixed(digits)}${unit}`,
            lane: block(half),
            band: block(rise(limit)),
            zero: `M ${left} ${middle} H ${right}`,
            bars: bars.join(' '),
        };
    });

    return { lanes, barWidth: Math.min(BAR, (step * 2) / 3) };
}
