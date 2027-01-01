import { type GlutenPatch } from '../../models/GlutenPatch';

import { clampToRange, glutenRatioRange } from './glutenControlRanges';

export type GlutenCurveSettings = Pick<
    GlutenPatch,
    'topology' | 'threshold' | 'ratio' | 'knee' | 'range' | 'makeup' | 'autoMakeup' | 'limitMode' | 'allButtons'
>;

/** Both axes of the curve, in dB, and the side of its square drawing in SVG units. */
export const CURVE_MIN_DB = -60;
export const CURVE_MAX_DB = 0;
export const CURVE_SIZE = 362;

export function curveX(levelDb: number): number {
    return (CURVE_SIZE * (levelDb - CURVE_MIN_DB)) / (CURVE_MAX_DB - CURVE_MIN_DB);
}

export function curveY(levelDb: number): number {
    return CURVE_SIZE - curveX(levelDb);
}

/** `curveX` as a share of the screen's width, for a mark placed outside the scaled drawing. */
export function curvePercentX(levelDb: number): string {
    return `${(100 * (levelDb - CURVE_MIN_DB)) / (CURVE_MAX_DB - CURVE_MIN_DB)}%`;
}

/** `curveY` as a share of the screen's height. */
export function curvePercentY(levelDb: number): string {
    return `${(100 * (CURVE_MAX_DB - levelDb)) / (CURVE_MAX_DB - CURVE_MIN_DB)}%`;
}

/** The soft-knee gain computer shared by the engine's topologies (`gain_computer.rs`). */
function softKneeReductionDb(levelDb: number, threshold: number, ratio: number, kneeWidth: number): number {
    const slope = 1 - 1 / ratio;
    const halfKnee = kneeWidth / 2;
    const overshoot = levelDb - threshold;

    if (overshoot <= -halfKnee) {
        return 0;
    }
    if (overshoot >= halfKnee) {
        return -slope * overshoot;
    }
    return (-0.5 * slope * (overshoot + halfKnee) ** 2) / kneeWidth;
}

/** `opto.rs`: the cell's ratio rises from 3:1 with the excess over the threshold, reaching its top at 20 dB. */
function optoReductionDb(levelDb: number, threshold: number, limitMode: boolean): number {
    const excess = Math.max(levelDb - threshold, 0);
    const maxRatio = limitMode ? 10 : 6;
    const ratio = 3 + (maxRatio - 3) * Math.min(excess / 20, 1);

    return -(excess * (1 - 1 / ratio));
}

/**
 * `refresh_auto_makeup` in `opto.rs`: half the reduction of a 0 dB input once the feedback cell settles,
 * found by bisection because the cell hears its own output.
 */
function optoAutoMakeupDb(threshold: number, limitMode: boolean): number {
    let lowReduction = 0;
    let highReduction = -threshold;
    for (let step = 0; step < 32; step += 1) {
        const reduction = (lowReduction + highReduction) / 2;
        if (reduction < -optoReductionDb(-reduction, threshold, limitMode)) {
            lowReduction = reduction;
        } else {
            highReduction = reduction;
        }
    }
    return (lowReduction + highReduction) / 4;
}

/** `diode.rs`: a compressor section, then a limiter section at -3 dB working on what it lets through. */
function diodeReductionDb(levelDb: number, threshold: number, ratio: number): number {
    const compressor = Math.max(softKneeReductionDb(levelDb, threshold, ratio, 4), -40);
    const limiter = softKneeReductionDb(levelDb + compressor, -3, 20, 1);

    return compressor + limiter;
}

/** Gain reduction (0 or below) of the first stage at a detector level. */
export function glutenReductionDb(levelDb: number, settings: GlutenCurveSettings): number {
    const { topology, threshold, knee, range, limitMode, allButtons } = settings;
    const ratio = clampToRange(settings.ratio, glutenRatioRange(topology));

    switch (topology) {
        case 'vca':
            return Math.max(softKneeReductionDb(levelDb, threshold, ratio, knee), -range);
        case 'opto':
            return optoReductionDb(levelDb, threshold, limitMode);
        case 'fet':
            // All buttons: the engine's 12:1 settles at 1.5 times that once its lag has run.
            return Math.max(softKneeReductionDb(levelDb, threshold, allButtons ? 18 : ratio, 3), -60);
        case 'diode':
            return diodeReductionDb(levelDb, threshold, ratio);
        default: {
            const unhandledTopology: never = topology;
            throw new Error(`Unknown Gluten topology: ${String(unhandledTopology)}`);
        }
    }
}

/** Makeup plus, with Auto gain on, what the engine adds for the first stage (`topology_auto_makeup`). */
export function glutenMakeupDb(settings: GlutenCurveSettings): number {
    const { topology, threshold, makeup, limitMode } = settings;

    if (!settings.autoMakeup) {
        return makeup;
    }
    if (topology === 'opto') {
        return makeup + optoAutoMakeupDb(threshold, limitMode);
    }
    // `auto_makeup` in `gain_computer.rs`: half the reduction of a 0 dB input. FET takes the knob's ratio,
    // All buttons or not.
    const ratio = clampToRange(settings.ratio, glutenRatioRange(topology));
    return makeup + (Math.max(-threshold, 0) * (1 - 1 / ratio)) / 2;
}

// The setting, as compressor curves draw it: detector level against reduction. The feedback path is not solved,
// and a blended second type is not drawn, nor is its share of Auto gain.
export function glutenOutputDb(
    levelDb: number,
    settings: GlutenCurveSettings,
    makeupDb = glutenMakeupDb(settings)
): number {
    const output = levelDb + glutenReductionDb(levelDb, settings) + makeupDb;

    return Math.max(CURVE_MIN_DB, Math.min(CURVE_MAX_DB, output));
}
