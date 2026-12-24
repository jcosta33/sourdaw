import { type GlutenPatch } from '../../models/GlutenPatch';

import { clampToRange, glutenRatioRange } from './glutenControlRanges';

export type GlutenCurveSettings = Pick<
    GlutenPatch,
    'topology' | 'threshold' | 'ratio' | 'knee' | 'range' | 'makeup' | 'limitMode' | 'allButtons'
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
    }
}

// The setting, as compressor curves draw it: detector level against reduction. The feedback path is not solved.
export function glutenOutputDb(levelDb: number, settings: GlutenCurveSettings): number {
    const output = levelDb + glutenReductionDb(levelDb, settings) + settings.makeup;

    return Math.max(CURVE_MIN_DB, Math.min(CURVE_MAX_DB, output));
}
