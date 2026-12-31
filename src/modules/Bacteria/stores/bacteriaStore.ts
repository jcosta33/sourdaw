/**
 * Reactive state for the Bacteria creative multi-effects processor.
 * Keyed by deviceId to support multiple simultaneous instances.
 */
import { createStore } from '#/infra/store/createStore';

import { type BacteriaModAssignment, type BacteriaPatch, DEFAULT_PATCH } from '../models/BacteriaPatch';

export type BacteriaUiLevel = 1 | 2 | 3 | 4 | 5;

export type BacteriaState = {
    patch: BacteriaPatch;
    inputDb: number;
    outputDb: number;
    /** Per-band RMS levels (up to 6 bands) */
    bandLevels: number[];
    latency: number;
    /** Currently selected band index in the UI */
    activeBand: number;
    /** Progressive disclosure level: 1=Play, 2=Shape, 3=Build, 4=Route, 5=Lab */
    uiLevel: BacteriaUiLevel;
    /** Currently selected effect module in Shape mode */
    activeModule: string;
};

export const DEFAULT_BACTERIA_STATE: BacteriaState = {
    patch: DEFAULT_PATCH,
    inputDb: -100,
    outputDb: -100,
    bandLevels: [-100, -100, -100, -100, -100, -100],
    latency: 0,
    activeBand: 0,
    uiLevel: 1,
    activeModule: 'distortion',
};

type BacteriaInstances = Record<string, BacteriaState>;

export const bacteriaStore = createStore<BacteriaInstances>({ initialData: {} });

const hydratedProjectDevices = new Set<string>();
const hydratedDeviceStates = new Map<string, unknown>();
let previousInstanceKeys = new Set<string>(Object.keys(bacteriaStore.value ?? {}));

bacteriaStore.subscribe((instances) => {
    if (!instances || Object.keys(instances).length === 0) {
        hydratedProjectDevices.clear();
        hydratedDeviceStates.clear();
        previousInstanceKeys.clear();
        return;
    }
    for (const deviceId of previousInstanceKeys) {
        if (!(deviceId in instances)) {
            hydratedProjectDevices.delete(deviceId);
            hydratedDeviceStates.delete(deviceId);
        }
    }
    previousInstanceKeys = new Set(Object.keys(instances));
});

/**
 * Whether `deviceId`'s current store entry has been hydrated from project truth
 * since it entered `bacteriaStore`. UI-level or meter writes that create the
 * store entry before mount/capture/morph do not count as project hydration.
 */
export function isBacteriaPatchHydrated(deviceId: string): boolean {
    return hydratedProjectDevices.has(deviceId);
}

/**
 * The `deviceState` reference last projected (or recorded as baseline) for
 * `deviceId`'s hydrated store entry.
 */
export function getHydratedBacteriaDeviceState(deviceId: string): unknown {
    return hydratedDeviceStates.get(deviceId);
}

/** Mark `deviceId`'s live store entry as hydrated from project truth. */
export function markBacteriaPatchHydrated(deviceId: string, deviceState?: unknown): void {
    hydratedProjectDevices.add(deviceId);
    hydratedDeviceStates.set(deviceId, deviceState);
}

export function getBacteriaState(deviceId: string): BacteriaState {
    return bacteriaStore.value?.[deviceId] ?? { ...DEFAULT_BACTERIA_STATE, patch: { ...DEFAULT_PATCH } };
}

export function setBacteriaParam<Key extends keyof BacteriaPatch>(
    deviceId: string,
    key: Key,
    value: BacteriaPatch[Key]
): void {
    const instances = bacteriaStore.value ?? {};
    const state = instances[deviceId] ?? { ...DEFAULT_BACTERIA_STATE, patch: { ...DEFAULT_PATCH } };
    bacteriaStore.set({ ...instances, [deviceId]: { ...state, patch: { ...state.patch, [key]: value } } });
}

export function setBacteriaBandParam<Key extends keyof BacteriaPatch['bands'][0]>(
    deviceId: string,
    bandIndex: number,
    key: Key,
    value: BacteriaPatch['bands'][0][Key]
): void {
    const instances = bacteriaStore.value ?? {};
    const state = instances[deviceId] ?? { ...DEFAULT_BACTERIA_STATE, patch: { ...DEFAULT_PATCH } };
    const bands = [...state.patch.bands];
    if (bandIndex < 0 || bandIndex >= bands.length) {
        return;
    }
    bands[bandIndex] = { ...bands[bandIndex]!, [key]: value };
    bacteriaStore.set({ ...instances, [deviceId]: { ...state, patch: { ...state.patch, bands } } });
}

export function setBacteriaUiLevel(deviceId: string, level: BacteriaUiLevel): void {
    const instances = bacteriaStore.value ?? {};
    const state = instances[deviceId] ?? { ...DEFAULT_BACTERIA_STATE, patch: { ...DEFAULT_PATCH } };
    bacteriaStore.set({ ...instances, [deviceId]: { ...state, uiLevel: level } });
}

export function setBacteriaActiveBand(deviceId: string, index: number): void {
    const instances = bacteriaStore.value ?? {};
    const state = instances[deviceId] ?? { ...DEFAULT_BACTERIA_STATE, patch: { ...DEFAULT_PATCH } };
    bacteriaStore.set({ ...instances, [deviceId]: { ...state, activeBand: index } });
}

export function setBacteriaActiveModule(deviceId: string, module: string): void {
    const instances = bacteriaStore.value ?? {};
    const state = instances[deviceId] ?? { ...DEFAULT_BACTERIA_STATE, patch: { ...DEFAULT_PATCH } };
    bacteriaStore.set({ ...instances, [deviceId]: { ...state, activeModule: module } });
}

export function loadBacteriaPatch(deviceId: string, patch: BacteriaPatch): void {
    const instances = bacteriaStore.value ?? {};
    const state = instances[deviceId] ?? { ...DEFAULT_BACTERIA_STATE, patch: { ...DEFAULT_PATCH } };
    // A loaded patch can have fewer active bands than the session had selected.
    const activeBand = Math.min(state.activeBand, Math.max(0, patch.bandCount - 1));
    bacteriaStore.set({ ...instances, [deviceId]: { ...state, patch, activeBand } });
}

/**
 * Replace the whole assignment list. Add, remove, undo, and a patch reload all
 * arrive as one replacement so the session table and the engine's always
 * describe the same routing — the engine table is replaced wholesale by the
 * same gesture's push.
 */
export function setBacteriaModAssignments(deviceId: string, assignments: BacteriaModAssignment[]): void {
    const instances = bacteriaStore.value ?? {};
    const state = instances[deviceId] ?? { ...DEFAULT_BACTERIA_STATE, patch: { ...DEFAULT_PATCH } };
    bacteriaStore.set({
        ...instances,
        [deviceId]: { ...state, patch: { ...state.patch, modAssignments: assignments } },
    });
}

/**
 * Store the flattened values one morph corner holds, keeping the corner's id
 * and name. Out-of-range corner indices are a no-op, mirroring the band
 * setter's bounds guard.
 */
export function setBacteriaSnapshotValues(
    deviceId: string,
    cornerIndex: number,
    paramValues: Record<string, number>
): void {
    const instances = bacteriaStore.value ?? {};
    const state = instances[deviceId] ?? { ...DEFAULT_BACTERIA_STATE, patch: { ...DEFAULT_PATCH } };
    const snapshots = [...state.patch.snapshots];
    if (cornerIndex < 0 || cornerIndex >= snapshots.length) {
        return;
    }
    snapshots[cornerIndex] = { ...snapshots[cornerIndex]!, paramValues: { ...paramValues } };
    bacteriaStore.set({ ...instances, [deviceId]: { ...state, patch: { ...state.patch, snapshots } } });
}

export function updateBacteriaMeters(
    deviceId: string,
    inputDb: number,
    outputDb: number,
    bandLevels?: number[],
    latency?: number
): void {
    const instances = bacteriaStore.value ?? {};
    const state = instances[deviceId] ?? { ...DEFAULT_BACTERIA_STATE, patch: { ...DEFAULT_PATCH } };
    bacteriaStore.set({
        ...instances,
        [deviceId]: {
            ...state,
            inputDb,
            outputDb,
            bandLevels: bandLevels ?? state.bandLevels,
            latency: latency ?? state.latency,
        },
    });
}
