/**
 * Grinder drum machine state store.
 * Holds the current kit, selected pad, sequencer state, and UI level.
 * Reactive — UI subscribes via useStore from #/infra/store/useStore.
 */

import { createStore } from '#/infra/store/createStore';

import { type ToasterKit, type PadState, createDefaultKit } from '../models/ToasterKit';

export type ToasterState = {
    kit: ToasterKit;
    selectedPadIndex: number;
    isPlaying: boolean;
    currentStep: number;
    uiLevel: 1 | 2 | 3 | 4 | 5;
    engineReady: boolean;
    activeVoices: number;
};

export const defaultToasterState: ToasterState = {
    kit: createDefaultKit(),
    selectedPadIndex: 0,
    isPlaying: false,
    currentStep: 0,
    uiLevel: 1,
    engineReady: false,
    activeVoices: 0,
};

type ToasterInstances = Record<string, ToasterState>;

export const toasterStore = createStore<ToasterInstances>({
    initialData: {},
});

// Kit-param writes that arrive before the device is registered. The panel mounts
// as soon as the device sits on its track, but the store record is created only
// when `audioDevice.loaded` fires (the WASM node finishing its async load), so a
// knob drag in that window reaches `updateKit` with no record to write. The
// engine side of that same write is already deferred — the loading placeholder's
// `setParam` buffers into `pendingParams`, which the loader replays
// (AudioEngine/engine/wasmDeviceRegistry.ts) — and the store defers it here the
// same way instead of discarding it. Registration creates the record and then
// flushes these updates on top, as a separate store write so kit-identity
// persistence records it as an edit rather than first sight.
const pendingKitUpdates = new Map<string, Partial<ToasterKit>>();

export function discardPendingToasterKitUpdates(deviceId: string): void {
    pendingKitUpdates.delete(deviceId);
}

// Pad selections made while the device is still loading, by device id. A store
// rather than a plain map because the panel renders in that window and must show
// the pressed pad at once: it reads this through `getToasterViewState`, and
// registration moves the entry onto the new record.
export const pendingPadSelectionStore = createStore<Record<string, number>>({
    initialData: {},
});

function clearPendingPadSelection(deviceId: string): void {
    const pending = pendingPadSelectionStore.value ?? {};
    if (!(deviceId in pending)) {
        return;
    }
    const next = { ...pending };
    delete next[deviceId];
    pendingPadSelectionStore.set(next);
}

/**
 * What a panel shows for a device: its record once registered, otherwise the
 * defaults carrying any pad the user already selected while it loaded.
 */
export function getToasterViewState(
    instances: ToasterInstances,
    pendingSelections: Record<string, number>,
    deviceId: string
): ToasterState {
    const registered = instances[deviceId];
    if (registered) {
        return registered;
    }
    const pendingIndex = pendingSelections[deviceId];
    if (pendingIndex === undefined) {
        return defaultToasterState;
    }
    return { ...defaultToasterState, selectedPadIndex: pendingIndex };
}

// Ids torn down by `unregisterToasterDevice`. A write arriving after teardown
// must not reach the device's next reload: a reload rehydrates project truth,
// and a stale queued write would corrupt it. Only never-seen ids may queue.
const retiredDeviceIds = new Set<string>();
const deviceLifetimes = new Map<string, object>();

export function captureToasterDeviceLifetime(deviceId: string): object | null {
    if (!toasterStore.value?.[deviceId]) {
        return null;
    }
    let lifetime = deviceLifetimes.get(deviceId);
    if (!lifetime) {
        lifetime = {};
        deviceLifetimes.set(deviceId, lifetime);
    }
    return lifetime;
}

/**
 * The single creation point for a Toaster instance record.
 *
 * Every mutator below refuses an unknown deviceId so a write arriving after
 * teardown cannot resurrect a deleted device. That guard is only safe because
 * registration — not a stray write — is what puts the record here. Removing
 * this function does not "fall back" to anything: the store stays empty and
 * every panel edit, step toggle and kit load becomes a silent no-op.
 *
 * Idempotent: re-registering a device that already has a record keeps that
 * record, so a reload never discards the edits it is holding.
 *
 * Each device gets its own kit object rather than sharing
 * `defaultToasterState.kit`, so no two instances can ever alias the same
 * pads/patterns arrays.
 */
export function registerToasterDevice(deviceId: string, initialKit?: ToasterKit): void {
    // A registration means the device is live again: post-teardown refusal ends
    // here, and writes go straight to the record from now on.
    retiredDeviceIds.delete(deviceId);
    const instances = toasterStore.value ?? {};
    if (instances[deviceId]) {
        return;
    }
    // `initialKit` is the kit project truth already holds for this device. Taking it
    // here rather than loading it in a second write matters: the record is created
    // holding its saved kit, so nothing ever observes this device carrying a default
    // kit it did not have, and a load produces no store change that looks like an edit.
    const kit = initialKit ?? createDefaultKit();
    deviceLifetimes.set(deviceId, {});
    const pendingSelection = pendingPadSelectionStore.value?.[deviceId];
    // A selection made while loading was checked against the default kit's pad
    // count; the registered kit may be shorter, so it is checked again here.
    const selectedPadIndex =
        pendingSelection !== undefined && pendingSelection < kit.pads.length
            ? pendingSelection
            : defaultToasterState.selectedPadIndex;
    clearPendingPadSelection(deviceId);
    toasterStore.set({ ...instances, [deviceId]: { ...defaultToasterState, kit, selectedPadIndex } });

    // Kit edits the user made while the device was still loading land here, on
    // top of the registration kit. Applied through `updateKit` (record now
    // exists) rather than merged into the create above, so the store emits a
    // second kit identity and persistence commits the edit.
    const pending = pendingKitUpdates.get(deviceId);
    if (!pending) {
        return;
    }
    pendingKitUpdates.delete(deviceId);
    updateKit(deviceId, pending);
}

export function unregisterToasterDevice(deviceId: string): void {
    const state = toasterStore.value;
    if (state && state[deviceId]) {
        const next = { ...state };
        delete next[deviceId];
        toasterStore.set(next);
    }
    // Teardown retires the id whether or not a record existed: a device
    // removed while still loading has queued writes and no record, and the
    // same id's next registration rehydrates project truth either way.
    pendingKitUpdates.delete(deviceId);
    clearPendingPadSelection(deviceId);
    retiredDeviceIds.add(deviceId);
    deviceLifetimes.delete(deviceId);
}

export function getToasterLifecycleDeviceIds(): string[] {
    const ids = new Set<string>(Object.keys(toasterStore.value ?? {}));
    for (const deviceId of Object.keys(pendingPadSelectionStore.value ?? {})) {
        ids.add(deviceId);
    }
    for (const deviceId of pendingKitUpdates.keys()) {
        ids.add(deviceId);
    }
    return [...ids];
}

/**
 * Clears the module-level registration bookkeeping (deferred kit writes and
 * retired ids). Called when module stores are reset for a project switch:
 * ids from the outgoing project must not constrain writes in the incoming
 * one, which may reuse the same persisted device ids.
 */
export function resetToasterDeviceLifecycleState(): void {
    pendingKitUpdates.clear();
    pendingPadSelectionStore.set({});
    retiredDeviceIds.clear();
    deviceLifetimes.clear();
}

function queuePadSelection(deviceId: string, index: number): void {
    if (retiredDeviceIds.has(deviceId)) {
        return;
    }
    if (!Number.isInteger(index) || index < 0 || index >= defaultToasterState.kit.pads.length) {
        return;
    }
    pendingPadSelectionStore.set({ ...pendingPadSelectionStore.value, [deviceId]: index });
}

export function selectPad(deviceId: string, index: number): void {
    const instances = toasterStore.value ?? {};
    const state = instances[deviceId];
    // No record. A torn-down device stays refused so selecting a pad cannot
    // resurrect it; a device still loading keeps the selection until
    // registration creates the record, as `updateKit` does for kit writes.
    if (!state) {
        queuePadSelection(deviceId, index);
        return;
    }
    if (index >= 0 && index < state.kit.pads.length) {
        toasterStore.set({ ...instances, [deviceId]: { ...state, selectedPadIndex: index } });
    }
}

export function updatePad(deviceId: string, index: number, updates: Partial<PadState>): void {
    const instances = toasterStore.value ?? {};
    const state = instances[deviceId];
    // Do not synthesize a default record for an unknown deviceId: a param
    // write arriving after teardown must not resurrect a deleted device.
    if (!state) {
        return;
    }
    const pads = [...state.kit.pads];
    if (!pads[index]) {
        return;
    }
    pads[index] = { ...pads[index], ...updates };
    toasterStore.set({ ...instances, [deviceId]: { ...state, kit: { ...state.kit, pads } } });
}

export function loadKit(deviceId: string, kit: ToasterKit): void {
    const instances = toasterStore.value ?? {};
    const state = instances[deviceId];
    // Unknown deviceId → no-op; loading a kit must not recreate a torn-down device.
    if (!state) {
        return;
    }
    const selectedPadIndex = kit.pads[state.selectedPadIndex] ? state.selectedPadIndex : 0;
    toasterStore.set({ ...instances, [deviceId]: { ...state, kit, selectedPadIndex } });
}

export function updateKit(deviceId: string, updates: Partial<ToasterKit>): void {
    const instances = toasterStore.value ?? {};
    const state = instances[deviceId];
    // Unknown deviceId → refused for a torn-down device, deferred for one still
    // loading; see the queueing rationale just below.
    if (!state) {
        // No record. A torn-down device stays refused — queueing a post-teardown
        // write would let it reach the id's next reload, which rehydrates
        // project truth. A device still loading (panel mounted, registration
        // not yet fired) gets the write deferred until registration creates the
        // record, mirroring the engine placeholder's `pendingParams` deferral
        // of the same write instead of discarding it.
        if (!retiredDeviceIds.has(deviceId)) {
            const pending = pendingKitUpdates.get(deviceId);
            pendingKitUpdates.set(deviceId, { ...pending, ...updates });
        }
        return;
    }

    toasterStore.set({
        ...instances,
        [deviceId]: {
            ...state,
            kit: {
                ...state.kit,
                ...updates,
            },
        },
    });
}

export function toggleStep(deviceId: string, padIndex: number, stepIndex: number): void {
    const instances = toasterStore.value ?? {};
    const state = instances[deviceId];
    // Unknown deviceId → no-op; a step toggle must not resurrect a torn-down device.
    if (!state) {
        return;
    }
    const pattern = state.kit.patterns.find((p) => p.id === state.kit.activePatternId);
    if (!pattern) {
        return;
    }
    const track = pattern.tracks.find((time) => time.padIndex === padIndex);
    if (!track || !track.steps[stepIndex]) {
        return;
    }

    const newSteps = [...track.steps];
    newSteps[stepIndex] = { ...newSteps[stepIndex]!, active: !newSteps[stepIndex]!.active };

    const newTracks = pattern.tracks.map((t) => (t.padIndex === padIndex ? { ...t, steps: newSteps } : t));
    const newPatterns = state.kit.patterns.map((p) => (p.id === pattern.id ? { ...p, tracks: newTracks } : p));
    toasterStore.set({ ...instances, [deviceId]: { ...state, kit: { ...state.kit, patterns: newPatterns } } });
}

export function setStepVelocity(deviceId: string, padIndex: number, stepIndex: number, velocity: number): void {
    const instances = toasterStore.value ?? {};
    const state = instances[deviceId];
    // Unknown deviceId → no-op; a velocity write must not resurrect a torn-down device.
    if (!state) {
        return;
    }
    const pattern = state.kit.patterns.find((p) => p.id === state.kit.activePatternId);
    if (!pattern) {
        return;
    }
    const track = pattern.tracks.find((time) => time.padIndex === padIndex);
    if (!track || !track.steps[stepIndex]) {
        return;
    }

    const newSteps = [...track.steps];
    newSteps[stepIndex] = { ...newSteps[stepIndex]!, velocity: Math.max(0, Math.min(1, velocity)) };

    const newTracks = pattern.tracks.map((t) => (t.padIndex === padIndex ? { ...t, steps: newSteps } : t));
    const newPatterns = state.kit.patterns.map((p) => (p.id === pattern.id ? { ...p, tracks: newTracks } : p));
    toasterStore.set({ ...instances, [deviceId]: { ...state, kit: { ...state.kit, patterns: newPatterns } } });
}
