/**
 * Levain instrument state store.
 * Holds the current patch, selected instrument, articulation state, and UI level.
 * Reactive — UI subscribes via useStore.
 * Keyed by deviceId.
 *
 * This store is a pure reactive state container. Engine calls belong in use
 * cases.
 */

import { createStore } from '#/infra/store/createStore';

import { type LevainBankSummary, type LevainLoadFailure } from '../models/LevainBankSummary';
import {
    type LevainPatch,
    type ArticulationType,
    type MicPositionState,
    type MicPositionType,
    createDefaultPatch,
} from '../models/LevainPatch';

export type LevainUiLevel = 1 | 2 | 3 | 4 | 5 | 6;

export type LevainState = {
    patch: LevainPatch;
    /** Project disclosure projection: Basic is 1, Expert is 6; legacy intermediate values show Basic. */
    uiLevel: LevainUiLevel;
    engineReady: boolean;
    sampleLoadProgress: number | null;
    /**
     * Non-null when the most recent sample load failed. Surfaced in the panel.
     * Optional so existing `LevainState` literals that do not set it still
     * satisfy the type.
     */
    sampleLoadError?: string | null;
    /**
     * Non-null when the last export's or freeze's own copy of the bank failed to load. Only a later such load
     * that succeeds clears it: the render goes on without the samples, so this is the musician's one notice.
     */
    offlineLoadError?: string | null;
    activeVoices: number;
    peakL: number;
    peakR: number;
    currentArticulationDisplay: string;
    /**
     * The loaded bank's playable mic names, in engine-index order, with null
     * at declared positions that have no retained note-on zone. A null array
     * means no bank is committed yet. A rejected replacement load restores
     * the previously committed bank's positions, because the engine keeps
     * sounding that bank. The Stage card renders only non-null positions.
     */
    loadedMicPositions: readonly (MicPositionType | null)[] | null;
    /**
     * The recordings the panel pictures: those of the bank the engine last committed, or, with none committed,
     * those of the bank loading now, once its manifest is read. Null when neither is known.
     */
    loadedBank: LevainBankSummary | null;
    /** Whether the engine sounds `loadedBank`. If not, its picture fills as the bank loads. */
    loadedBankSounds: boolean;
};

export const defaultLevainState: LevainState = {
    patch: createDefaultPatch(),
    uiLevel: 1,
    engineReady: false,
    sampleLoadProgress: null,
    sampleLoadError: null,
    offlineLoadError: null,
    activeVoices: 0,
    peakL: 0,
    peakR: 0,
    currentArticulationDisplay: 'Long',
    loadedMicPositions: null,
    loadedBank: null,
    loadedBankSounds: false,
};

type LevainInstances = Record<string, LevainState>;

/** The failure to report now. A render's waits while a live load runs or has failed. */
export function shownLoadFailure(state: LevainState): LevainLoadFailure | null {
    const liveError = state.sampleLoadError ?? null;
    if (liveError !== null) {
        return { of: 'live-bank', message: liveError };
    }

    const renderError = state.offlineLoadError ?? null;
    if (renderError === null || state.sampleLoadProgress !== null) {
        return null;
    }
    return { of: 'render', message: renderError };
}

export const levainStore = createStore<LevainInstances>({
    initialData: {},
});

// Pure store mutations, no engine calls; engine sync lives in the param bridge.

// Mutators no-op when the device has no registered entry. Seeding a default
// entry here would resurrect a phantom instance after unregisterLevainDevice
// (e.g. a rAF-batched param flush arriving post-teardown). Registration is the
// only place that creates an entry (see registerLevainDevice).

export function setLevainParam<TKey extends keyof LevainPatch>(
    deviceId: string,
    key: TKey,
    value: LevainPatch[TKey]
): void {
    const instances = levainStore.value ?? {};
    const state = instances[deviceId];
    if (!state) {
        return;
    }
    levainStore.set({
        ...instances,
        [deviceId]: {
            ...state,
            patch: { ...state.patch, [key]: value },
        },
    });
}

export function setSampleLoadProgress(deviceId: string, progress: number | null): void {
    const instances = levainStore.value ?? {};
    const state = instances[deviceId];
    if (!state) {
        return;
    }
    // Starting a fresh load (progress becomes a number) clears any prior error.
    const sampleLoadError = progress === null ? state.sampleLoadError : null;
    levainStore.set({ ...instances, [deviceId]: { ...state, sampleLoadProgress: progress, sampleLoadError } });
}

/** Leaves the live load's progress and error as they are. */
export function setOfflineLoadError(deviceId: string, error: string | null): void {
    const instances = levainStore.value ?? {};
    const state = instances[deviceId];
    if (!state || (state.offlineLoadError ?? null) === error) {
        return;
    }
    levainStore.set({ ...instances, [deviceId]: { ...state, offlineLoadError: error } });
}

export function setSampleLoadError(deviceId: string, error: string | null): void {
    const instances = levainStore.value ?? {};
    const state = instances[deviceId];
    if (!state) {
        return;
    }
    // A failed load leaves no in-flight progress; clear the bar so the panel
    // shows the error instead of a stale percentage.
    levainStore.set({ ...instances, [deviceId]: { ...state, sampleLoadError: error, sampleLoadProgress: null } });
}

export function setCurrentArticulation(deviceId: string, articulation: ArticulationType): void {
    const instances = levainStore.value ?? {};
    const state = instances[deviceId];
    if (!state) {
        return;
    }
    const entry = state.patch.articulations.find((a) => a.type === articulation);
    levainStore.set({
        ...instances,
        [deviceId]: {
            ...state,
            patch: { ...state.patch, currentArticulation: articulation },
            currentArticulationDisplay: entry ? entry.name : articulation,
        },
    });
}

export function setMacro(deviceId: string, index: number, value: number): void {
    const instances = levainStore.value ?? {};
    const state = instances[deviceId];
    if (!state) {
        return;
    }
    if (index >= 0 && index < 8) {
        const macros = [...state.patch.macros] as LevainPatch['macros'];
        macros[index] = value;
        levainStore.set({
            ...instances,
            [deviceId]: {
                ...state,
                patch: { ...state.patch, macros },
            },
        });
    }
}

/**
 * Update a mic position in the store. Engine sync is the caller's responsibility.
 */
export function updateMicPosition(deviceId: string, index: number, updates: Partial<MicPositionState>): void {
    const instances = levainStore.value ?? {};
    const state = instances[deviceId];
    if (!state) {
        return;
    }
    if (index >= 0 && index < state.patch.micPositions.length) {
        // Clamp volume to its nominal [0,1] range at the store boundary so the
        // fader's forward (volume→dB) and inverse (dB→volume) scaling agree.
        const clampedUpdates =
            updates.volume === undefined ? updates : { ...updates, volume: Math.max(0, Math.min(1, updates.volume)) };
        const micPositions = state.patch.micPositions.map((mic, i) => {
            if (i === index) {
                return { ...mic, ...clampedUpdates };
            }
            return mic;
        });
        levainStore.set({
            ...instances,
            [deviceId]: {
                ...state,
                patch: { ...state.patch, micPositions },
            },
        });
    }
}

/**
 * Record the mic positions the currently-loaded bank carries, keyed by engine
 * index. Cleared to null when a new load starts, so the panel never shows a
 * stale bank's controls while a different one is loading. The param bridge keeps
 * its own record of the bank the engine last actually committed,
 * independent of this field: on a successful load this is set to the loaded
 * names, and on a failed load it is set to that committed record (or null
 * when nothing was ever committed) rather than cleared, because the engine
 * keeps sounding whatever bank it last committed regardless of how the
 * replacement failed.
 */
export function setLoadedMicPositions(deviceId: string, positions: readonly (MicPositionType | null)[] | null): void {
    const instances = levainStore.value ?? {};
    const state = instances[deviceId];
    if (!state) {
        return;
    }
    levainStore.set({ ...instances, [deviceId]: { ...state, loadedMicPositions: positions } });
}

export function setLoadedBank(deviceId: string, loadedBank: LevainBankSummary | null, loadedBankSounds: boolean): void {
    const instances = levainStore.value ?? {};
    const state = instances[deviceId];
    if (!state || (state.loadedBank === loadedBank && state.loadedBankSounds === loadedBankSounds)) {
        return;
    }
    levainStore.set({ ...instances, [deviceId]: { ...state, loadedBank, loadedBankSounds } });
}

export function setEngineReady(deviceId: string, ready: boolean): void {
    const instances = levainStore.value ?? {};
    const state = instances[deviceId];
    if (!state) {
        return;
    }
    levainStore.set({ ...instances, [deviceId]: { ...state, engineReady: ready } });
}
