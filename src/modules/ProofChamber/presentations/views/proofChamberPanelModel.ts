import { decayToRt60Seconds } from '#/utils/reverbDecayLaw';

import { ALGORITHM_LABELS } from '../../models/ProofChamberAlgorithmGating';
import {
    BOOLEAN_ENGINE_FIELDS,
    NUMERIC_ENGINE_FIELDS,
    PARAM_MAP,
    PROOF_CHAMBER_ALGORITHMS,
    proofChamberAlgorithmFromWireValue,
    type ProofChamberAlgorithm,
    type ProofChamberEngineState,
    type SpaceType,
    usesRt60DecayLaw,
} from '../../models/ProofChamberState';

export const SPACES: ReadonlyArray<{ id: SpaceType; label: string }> = [
    { id: 'hall', label: 'Hall' },
    { id: 'room', label: 'Room' },
    { id: 'plate', label: 'Plate' },
    { id: 'chamber', label: 'Chamber' },
    { id: 'cathedral', label: 'Cathedral' },
    { id: 'shimmer', label: 'Shimmer' },
    { id: 'infinite', label: 'Infinite' },
    { id: 'spring', label: 'Spring' },
];

export const defaultTrackState = { tracks: [], selectedTrackId: null, ghostClips: [] };

export const VINTAGE_MODES = [
    { id: 0, label: 'Modern' },
    { id: 1, label: '80s' },
    { id: 2, label: '70s' },
] as const;

/**
 * The three saturation curves the plate implements, in the engine's own order.
 *
 * The ids are the wire values `ProofChamber::set_param` reads through
 * `(value as u8).min(2)`, so the labels and the curves cannot drift apart
 * without someone renumbering this list.
 */
export const SATURATION_CURVES = [
    { id: 0, label: 'Tanh' },
    { id: 1, label: 'Cheby' },
    { id: 2, label: 'Clip' },
] as const;

export const SHIMMER_PITCHES = [
    { id: 0, label: 'Fifth' },
    { id: 1, label: 'Octave' },
] as const;

export const ALGORITHMS = PROOF_CHAMBER_ALGORITHMS.map((id) => ({ id, label: ALGORITHM_LABELS[id] }));

export const CHAMBER_VIEWS = [
    { id: 'reverb', label: 'Reverb' },
    { id: 'signal-flow', label: 'Signal flow' },
] as const;
export type ChamberView = (typeof CHAMBER_VIEWS)[number]['id'];

export function formatValue(value: number, unit: string): string {
    if (unit === '%') {
        return `${Math.round(value * 100)}%`;
    }
    if (unit === 'ms') {
        return `${Math.round(value)} ms`;
    }
    if (unit === 'Hz') {
        return value >= 1000 ? `${(value / 1000).toFixed(1)} kHz` : `${Math.round(value)} Hz`;
    }
    if (unit === 'bipolar') {
        const printed = value.toFixed(2).replaceAll('-', '−');
        return value > 0 ? `+${printed}` : printed;
    }
    return value.toFixed(2);
}

/**
 * The Decay readout. `decay` is stored as a normalised 0…0.999 coefficient, so
 * seconds are only shown for the algorithms whose engine actually converts it
 * into an RT60 — printing a tail length for the plate or the spring would
 * describe a number their DSP never produces.
 */
export function formatDecayReadout(decay: number, algorithm: ProofChamberAlgorithm): string {
    if (usesRt60DecayLaw(algorithm)) {
        return `${decayToRt60Seconds(decay).toFixed(1)} s`;
    }
    return decay.toFixed(3);
}

export type ChamberControlRange = {
    min: number;
    max: number;
};

export function decayRangeForAlgorithm(algorithm: ProofChamberAlgorithm): ChamberControlRange {
    if (algorithm === 'spring') {
        return { min: 0, max: 0.95 };
    }
    if (algorithm === 'reverse') {
        return { min: 0, max: 0.99 };
    }
    return { min: 0, max: 0.999 };
}

export function dampingRangeForAlgorithm(algorithm: ProofChamberAlgorithm): ChamberControlRange {
    if (algorithm === 'spring') {
        return { min: 0, max: 0.99 };
    }
    return { min: 0, max: 0.999 };
}

export function clampToRange(value: number, range: ChamberControlRange): number {
    return Math.max(range.min, Math.min(range.max, value));
}

/**
 * The engine state project truth describes, overlaid on `base`.
 *
 * The space-load rollback must not snapshot the live engine store: an earlier
 * optimistic click may still own it, and a snapshot read back from there would
 * restore that click's preset as if it were the pre-click state. Project truth
 * never moves on an optimistic write, so every persisted field is read from
 * `parameterValues` — the same projection `hydrateChamberStateFromProject`
 * applies on project open — while the fields truth does not hold (the
 * session-only `space`) stay as `base` has them. `base` is the updater's own
 * pre-write state, so a device with nothing stored yet still rolls back to
 * what the click actually replaced.
 */
export function engineStateFromProjectParameters(
    parameterValues: Record<string, number> | undefined,
    base: ProofChamberEngineState
): ProofChamberEngineState {
    if (parameterValues === undefined) {
        return base;
    }
    const restored: ProofChamberEngineState = structuredClone(base);
    for (const field of NUMERIC_ENGINE_FIELDS) {
        const paramId = PARAM_MAP[field];
        if (paramId === undefined) {
            continue;
        }
        const stored = parameterValues[paramId];
        if (typeof stored === 'number' && Number.isFinite(stored)) {
            restored[field] = stored;
        }
    }
    for (const field of BOOLEAN_ENGINE_FIELDS) {
        const paramId = PARAM_MAP[field];
        if (paramId === undefined) {
            continue;
        }
        const stored = parameterValues[paramId];
        if (typeof stored === 'number' && Number.isFinite(stored)) {
            restored[field] = stored > 0.5;
        }
    }
    const storedAlgorithm = parameterValues.algorithm;
    if (typeof storedAlgorithm === 'number' && Number.isFinite(storedAlgorithm)) {
        restored.algorithm = proofChamberAlgorithmFromWireValue(storedAlgorithm);
    }
    return restored;
}
