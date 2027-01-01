import { logger } from '#/infra/logger/appLogger';
import { type resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';
import { type updateDeviceParam, type updateDevicePatch } from '#/modules/AudioEngine/useCases';
import { createFindDeviceRef, type DeviceRef, type GetAllTracksFn } from '#/utils/createFindDeviceRef';
import { createRafBatcher, type RafBatcher } from '#/utils/DOM/createRafBatcher';

import { encodeBacteriaBody } from '../../models/BacteriaBodyIndex';
import { type BacteriaBand, type BacteriaPatch } from '../../models/BacteriaPatch';
import { type bacteriaParameterPersistencePort } from '../bacteriaParameterPersistencePort';

export { createFindDeviceRef };
export type { DeviceRef, GetAllTracksFn };
export type UpdateDeviceParamFn = typeof updateDeviceParam;
export type UpdateDevicePatchFn = typeof updateDevicePatch;
export type PersistDeviceParamFn = typeof bacteriaParameterPersistencePort.write;
export type ResolveEligibleDeviceWriteTargetFn = typeof resolveEligibleDeviceWriteTarget;

export type BacteriaBatchEntry = { deviceId: string; key: string; value: number };
export const paramBatcher: RafBatcher<BacteriaBatchEntry> = createRafBatcher<BacteriaBatchEntry>();

/**
 * Top-level `BacteriaPatch` keys that are NOT scalar audio parameters and so
 * are never pushed to the engine as a single `(paramId, value)` message:
 *   - `name`            — display label, no audio meaning
 *   - `bands`           — array; pushed per-band with a `band{i}_` prefix
 *   - `modAssignments`  — structured routing rows; pushed as one table through
 *     the patch door (`updateDevicePatch`), which the scalar door cannot spell
 *   - `snapshots`       — UI/persistence-only XY-morph metadata
 *   - `morphX`/`morphY` — the morph pad's crosshair position. Morphing is
 *     resolved in the UI and reaches the engine through the ordinary scalar
 *     params it interpolates (see `interpolateMorphSnapshot`), so the position
 *     itself is no more an engine parameter than the corners are.
 *
 * Every other key is a scalar (number / boolean / enum-string) the engine
 * understands. Iterating the patch keys minus this set — instead of a parallel
 * hand-maintained string list — guarantees new scalar params (e.g. lfo1Sync /
 * lfo2Sync) are pushed without a second edit, and that the two lists can never
 * silently drift apart.
 */
export const NON_SCALAR_GLOBAL_KEYS = new Set<keyof BacteriaPatch>([
    'name',
    'bands',
    'modAssignments',
    'snapshots',
    'morphX',
    'morphY',
]);

/**
 * Per-band keys a morph corner does not carry. `convolutionIr` chooses one
 * physical body, and there is no body between wood and metal: interpolated, the
 * index would land on whichever body it rounds to and switch it mid-gesture.
 * A drive curve is one drawing: its handles only mean something together with
 * the flag that says it was drawn, so a corner carries none of the five.
 * All of them still travel every other route a scalar does.
 */
export const NON_MORPHED_BAND_KEYS = new Set<keyof BacteriaBand>([
    'convolutionIr',
    'driveCurveDrawn',
    'driveCurveX1',
    'driveCurveY1',
    'driveCurveX2',
    'driveCurveY2',
]);

export const DISTORTION_MODE_INDEX = {
    'soft-clip': 0,
    'hard-clip': 1,
    foldback: 2,
    wavefold: 3,
    bitcrush: 4,
    tube: 5,
    breakdown: 6,
    smudge: 7,
    custom: 8,
} as const;

export const FILTER_MODE_INDEX = {
    lowpass: 0,
    highpass: 1,
    bandpass: 2,
    notch: 3,
    formant: 4,
    comb: 5,
} as const;

export const GRAIN_WINDOW_INDEX = {
    hann: 0,
    gaussian: 1,
} as const;

export const CROSSOVER_MODE_INDEX = {
    lr4: 0,
    'linear-phase': 1,
} as const;

export const ROUTING_MODE_INDEX = {
    serial: 0,
    parallel: 1,
    'mid-side': 2,
} as const;

const DISTORTION_MODE_LOOKUP: ReadonlyMap<string, number> = new Map(Object.entries(DISTORTION_MODE_INDEX));
const FILTER_MODE_LOOKUP: ReadonlyMap<string, number> = new Map(Object.entries(FILTER_MODE_INDEX));
const GRAIN_WINDOW_LOOKUP: ReadonlyMap<string, number> = new Map(Object.entries(GRAIN_WINDOW_INDEX));
const CROSSOVER_MODE_LOOKUP: ReadonlyMap<string, number> = new Map(Object.entries(CROSSOVER_MODE_INDEX));
const ROUTING_MODE_LOOKUP: ReadonlyMap<string, number> = new Map(Object.entries(ROUTING_MODE_INDEX));

// Intentionally non-audio string fields: encodePatchValue returning null for
// them is expected, not a misconfiguration.
const NON_AUDIO_STRING_KEYS = new Set<string>(['name']);

export function encodePatchValue(key: string, value: unknown): number | null {
    if (typeof value === 'number') {
        return value;
    }

    if (typeof value === 'boolean') {
        return value ? 1 : 0;
    }

    if (typeof value !== 'string') {
        return null;
    }

    if (key === 'distortionMode') {
        return DISTORTION_MODE_LOOKUP.get(value) ?? 0;
    }

    if (key === 'filterMode') {
        return FILTER_MODE_LOOKUP.get(value) ?? 0;
    }

    if (key === 'grainWindow') {
        return GRAIN_WINDOW_LOOKUP.get(value) ?? 0;
    }

    if (key === 'crossoverMode') {
        return CROSSOVER_MODE_LOOKUP.get(value) ?? 0;
    }

    if (key === 'globalRouting' || key === 'routingMode') {
        return ROUTING_MODE_LOOKUP.get(value) ?? 0;
    }

    if (key === 'convolutionIr') {
        return encodeBacteriaBody(value);
    }

    // An unrecognized string-valued key would silently never reach the engine.
    // Warn unless the key is a known non-audio field so a new string param
    // surfaces during dev instead of being dropped without a trace.
    if (!NON_AUDIO_STRING_KEYS.has(key)) {
        logger.warn(
            `[bacteriaParamBridge] encodePatchValue: no encoding for string key "${key}" (value "${value}"); ` +
                'engine write dropped. Add a known mode-index map or register it in NON_AUDIO_STRING_KEYS.'
        );
    }

    return null;
}
