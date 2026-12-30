import { type GlutenTopology } from '../../models/GlutenPatch';

export function normalize(value: number, min: number, max: number): number {
    return Math.max(0, Math.min(1, (value - min) / (max - min)));
}

export type GlutenControlRange = {
    min: number;
    max: number;
};

export function glutenRatioRange(topology: GlutenTopology): GlutenControlRange {
    if (topology === 'diode') {
        return { min: 1.5, max: 6 };
    }
    return { min: 1, max: 20 };
}

export function glutenAttackRange(topology: GlutenTopology): GlutenControlRange {
    if (topology === 'diode') {
        return { min: 0.5, max: 30 };
    }
    if (topology === 'fet') {
        return { min: 0.02, max: 2 };
    }
    return { min: 0.02, max: 250 };
}

/** A range that ends at 2 ms is steered in finer steps than a wide one. */
export function glutenAttackStep(range: GlutenControlRange): number {
    if (range.max <= 2) {
        return 0.01;
    }
    return 0.1;
}

export function clampToRange(value: number, range: GlutenControlRange): number {
    return Math.max(range.min, Math.min(range.max, value));
}
