/**
 * The LFO's wave as the engine plays it (`crates/daw-dsp/src/fermenter/lfo.rs`), with its phase in cycles from
 * 0, where every note starts it.
 */
import { LFO_SHAPE_NAMES } from './FermenterPatch';

/** The engine's highest rate. */
const MAX_LFO_RATE_HZ = 5000;

/** The shape the engine plays for a stored value: it truncates and holds to the four there are. */
export function lfoShapeOf(shape: number): number {
    if (!Number.isFinite(shape)) {
        return 0;
    }
    return Math.min(LFO_SHAPE_NAMES.length - 1, Math.max(0, Math.trunc(shape)));
}

/** The rate the engine plays for a stored value. */
export function lfoRateOf(rate: number): number {
    if (!Number.isFinite(rate)) {
        return 0;
    }
    return Math.min(MAX_LFO_RATE_HZ, Math.max(0, rate));
}

/** The wave's value, from -1 to 1, at a phase from 0 up to 1. */
export function lfoValue(shape: number, phase: number): number {
    switch (lfoShapeOf(shape)) {
        case 1:
            return phase < 0.5 ? 4 * phase - 1 : 3 - 4 * phase;
        case 2:
            return 2 * phase - 1;
        case 3:
            return phase < 0.5 ? 1 : -1;
        default:
            return Math.sin(phase * Math.PI * 2);
    }
}
