/**
 * Reactive state for the Grinder amp simulator.
 * Keyed by deviceId to support multiple simultaneous instances.
 */
import { createStore } from '#/infra/store/createStore';

import {
    type GrinderMic,
    type GrinderPatch,
    type GrinderPedal,
    type GrinderPedalType,
    DEFAULT_PATCH,
    getGrinderSupportedChainOrder,
    isSupportedGrinderChainPedalType,
    migrateGrinderPatch,
} from '../models/GrinderPatch';
import { applyGrinderProjectParameters } from '../models/GrinderProjectParameterMap';

import { grinderNeuralLibraryStore } from './grinderNeuralLibraryStore';

export type GrinderState = {
    patch: GrinderPatch;
    basePatch: GrinderPatch;
};

export const DEFAULT_GRINDER_STATE: GrinderState = {
    patch: DEFAULT_PATCH,
    basePatch: DEFAULT_PATCH,
};

type GrinderInstances = Record<string, GrinderState>;

export const grinderStore = createStore<GrinderInstances>({ initialData: {} });

function createDefaultGrinderState(): GrinderState {
    const patch = migrateGrinderPatch(DEFAULT_PATCH);
    return {
        patch,
        basePatch: migrateGrinderPatch(patch),
    };
}

function normalizeGrinderState(state: Partial<GrinderState> | undefined): GrinderState {
    if (!state) {
        return createDefaultGrinderState();
    }

    const patch = migrateGrinderPatch(state.patch ?? DEFAULT_PATCH);
    const basePatch = migrateGrinderPatch(state.basePatch ?? patch);

    return {
        patch,
        basePatch,
    };
}

export function getGrinderState(deviceId: string): GrinderState {
    return normalizeGrinderState(grinderStore.value?.[deviceId]);
}

export function setGrinderParam<Key extends keyof GrinderPatch>(
    deviceId: string,
    key: Key,
    value: GrinderPatch[Key]
): void {
    const instances = grinderStore.value ?? {};
    const state = normalizeGrinderState(instances[deviceId]);
    // Single-param edits touch only the live patch. `basePatch` is the stable
    // base that `recallGrinderSnapshot` reads from; mutating it here would let a
    // knob turned during an active snapshot contaminate the base for every other
    // snapshot. The base is reset only by loadGrinderPatch / replaceGrinderPatchLocally.
    grinderStore.set({
        ...instances,
        [deviceId]: {
            ...state,
            patch: { ...state.patch, [key]: value },
        },
    });
}

export function loadGrinderPatch(deviceId: string, patch: GrinderPatch): GrinderPatch {
    const instances = grinderStore.value ?? {};
    const state = normalizeGrinderState(instances[deviceId]);
    const migrated_patch = migrateGrinderPatch(patch);
    grinderStore.set({
        ...instances,
        [deviceId]: {
            ...state,
            patch: migrated_patch,
            basePatch: migrateGrinderPatch(migrated_patch),
        },
    });
    return migrated_patch;
}

export function replaceGrinderPatchLocally(deviceId: string, patch: GrinderPatch): void {
    const instances = grinderStore.value ?? {};
    const state = normalizeGrinderState(instances[deviceId]);

    const migrated_patch = migrateGrinderPatch(patch);
    grinderStore.set({
        ...instances,
        [deviceId]: {
            ...state,
            patch: migrated_patch,
            basePatch: migrateGrinderPatch(migrated_patch),
        },
    });
}

export function replaceGrinderProjectParameters(
    deviceId: string,
    parameterValues: Readonly<Record<string, unknown>>,
    presetName?: string
): void {
    const instances = grinderStore.value ?? {};
    const state = normalizeGrinderState(instances[deviceId]);
    const patch = presetName === undefined ? state.patch : { ...state.patch, name: presetName };
    const next_patch = applyGrinderProjectParameters(
        patch,
        parameterValues,
        grinderNeuralLibraryStore.value?.entries ?? []
    );
    grinderStore.set({
        ...instances,
        [deviceId]: {
            ...state,
            // The imported-neural library rides along so a record carrying a
            // capture's `neuralCustom*` keys can resolve back to its library
            // entry's full profile and name on project reload.
            patch: next_patch,
            basePatch: alignBasePatchChainOrder(state.basePatch, next_patch),
        },
    });
}

function alignBaseChainOrder(
    base_pedals: readonly GrinderPedal[],
    project_pedals: readonly GrinderPedal[]
): readonly GrinderPedal[] {
    const base_supported = base_pedals.filter((pedal) => isSupportedGrinderChainPedalType(pedal.type));
    const base_types = new Set(base_supported.map((pedal) => pedal.type));
    if (base_types.size !== base_supported.length) {
        return base_pedals;
    }

    const desired_types = getGrinderSupportedChainOrder(project_pedals, { include_missing: false }).filter(
        (pedal_type) => base_types.has(pedal_type)
    );
    if (desired_types.length !== base_supported.length) {
        return base_pedals;
    }
    const pedals_by_type = new Map(base_supported.map((pedal) => [pedal.type, pedal]));
    const ordered = desired_types.map((pedal_type) => pedals_by_type.get(pedal_type));
    if (ordered.includes(undefined)) {
        return base_pedals;
    }
    if (base_supported.every((pedal, index) => pedal === ordered[index])) {
        return base_pedals;
    }

    let next_supported_index = 0;
    return base_pedals.map((pedal) => {
        if (!isSupportedGrinderChainPedalType(pedal.type)) {
            return pedal;
        }
        const ordered_pedal = ordered[next_supported_index] ?? pedal;
        next_supported_index += 1;
        return ordered_pedal;
    });
}

function alignBasePatchChainOrder(base_patch: GrinderPatch, next_patch: GrinderPatch): GrinderPatch {
    const pre_pedals = alignBaseChainOrder(base_patch.prePedals, next_patch.prePedals);
    const post_pedals = alignBaseChainOrder(base_patch.postPedals, next_patch.postPedals);
    if (pre_pedals === base_patch.prePedals && post_pedals === base_patch.postPedals) {
        return base_patch;
    }
    return { ...base_patch, prePedals: [...pre_pedals], postPedals: [...post_pedals] };
}

function upsertPedal(
    pedals: readonly GrinderPedal[],
    type: GrinderPedalType,
    defaults: GrinderPedal,
    update: (pedal: GrinderPedal) => GrinderPedal
): GrinderPedal[] {
    const existing = pedals.find((pedal) => pedal.type === type);
    if (!existing) {
        return [...pedals, update(defaults)];
    }
    return pedals.map((pedal) => (pedal.type === type ? update(pedal) : pedal));
}

export function setGrinderPedalParam(
    deviceId: string,
    isPost: boolean,
    pedalType: GrinderPedalType,
    paramKey: string,
    value: number,
    defaults: GrinderPedal
): void {
    const instances = grinderStore.value ?? {};
    const state = normalizeGrinderState(instances[deviceId]);

    const chainKey = isPost ? 'postPedals' : 'prePedals';
    const nextPedals = upsertPedal(state.patch[chainKey], pedalType, defaults, (current) => ({
        ...current,
        ...(paramKey === 'enabled' ? { enabled: value > 0.5 } : { params: { ...current.params, [paramKey]: value } }),
    }));

    // Single-param edits touch only the live patch; leave the stable `basePatch`
    // intact so an edit during an active snapshot does not contaminate the base.
    grinderStore.set({
        ...instances,
        [deviceId]: {
            ...state,
            patch: { ...state.patch, [chainKey]: nextPedals },
        },
    });
}

export function setGrinderMicParam<Key extends keyof GrinderMic>(
    deviceId: string,
    micIndex: 1 | 2,
    key: Key,
    value: GrinderMic[Key]
): void {
    const instances = grinderStore.value ?? {};
    const state = normalizeGrinderState(instances[deviceId]);

    const micKey = micIndex === 1 ? 'mic1' : 'mic2';
    // Single-param edits touch only the live patch; leave the stable `basePatch`
    // intact so an edit during an active snapshot does not contaminate the base.
    grinderStore.set({
        ...instances,
        [deviceId]: {
            ...state,
            patch: {
                ...state.patch,
                [micKey]: { ...state.patch[micKey], [key]: value },
            },
        },
    });
}

export function movePedalTypeInArray(
    pedals: readonly GrinderPedal[],
    pedalType: GrinderPedalType,
    direction: 'left' | 'right'
): GrinderPedal[] {
    const current_index = pedals.findIndex((pedal) => pedal.type === pedalType);
    if (current_index < 0) {
        return [...pedals];
    }

    let swap_index: number | undefined;
    if (direction === 'left') {
        for (let index = current_index - 1; index >= 0; index -= 1) {
            if (isSupportedGrinderChainPedalType(pedals[index]!.type)) {
                swap_index = index;
                break;
            }
        }
    } else {
        for (let index = current_index + 1; index < pedals.length; index += 1) {
            if (isSupportedGrinderChainPedalType(pedals[index]!.type)) {
                swap_index = index;
                break;
            }
        }
    }

    if (swap_index === undefined) {
        return [...pedals];
    }

    const next_pedals = [...pedals];
    const current = next_pedals[current_index];
    next_pedals[current_index] = next_pedals[swap_index]!;
    next_pedals[swap_index] = current!;
    return next_pedals;
}

export function moveGrinderPedalInChain(
    deviceId: string,
    isPost: boolean,
    pedalType: GrinderPedalType,
    direction: 'left' | 'right'
): GrinderPatch | null {
    const instances = grinderStore.value ?? {};
    const state = normalizeGrinderState(instances[deviceId]);
    const chainKey = isPost ? 'postPedals' : 'prePedals';

    const nextPedals = movePedalTypeInArray(state.patch[chainKey], pedalType, direction);
    const nextBasePedals = movePedalTypeInArray(state.basePatch[chainKey], pedalType, direction);

    const nextPatch = { ...state.patch, [chainKey]: nextPedals };
    const nextBasePatch = { ...state.basePatch, [chainKey]: nextBasePedals };

    grinderStore.set({
        ...instances,
        [deviceId]: {
            ...state,
            patch: nextPatch,
            basePatch: nextBasePatch,
        },
    });

    return nextPatch;
}

function applySnapshotToPedals(pedals: readonly GrinderPedal[], bypassStates: Record<string, boolean>): GrinderPedal[] {
    return pedals.map((pedal) =>
        pedal.id in bypassStates ? { ...pedal, enabled: bypassStates[pedal.id] ?? pedal.enabled } : pedal
    );
}

export function computeGrinderSnapshotPatch(basePatch: GrinderPatch, snapshotIndex: number): GrinderPatch | null {
    const snapshot = basePatch.snapshots[snapshotIndex];
    if (!snapshot) {
        return null;
    }

    const nextPatch: GrinderPatch = {
        ...basePatch,
        activeSnapshot: snapshotIndex,
        prePedals: applySnapshotToPedals(basePatch.prePedals, snapshot.bypassStates),
        postPedals: applySnapshotToPedals(basePatch.postPedals, snapshot.bypassStates),
    };

    for (const [key, value] of Object.entries(snapshot.paramOverrides)) {
        // paramOverrides only carries numbers, so only apply them to patch keys that
        // currently hold a number — never clobber a string-enum or boolean field.
        if (key in nextPatch && typeof nextPatch[key as keyof GrinderPatch] === 'number') {
            (nextPatch as Record<string, unknown>)[key] = value;
        }
    }

    return nextPatch;
}

export function recallGrinderSnapshot(deviceId: string, snapshotIndex: number): GrinderPatch | null {
    const instances = grinderStore.value ?? {};
    const state = normalizeGrinderState(instances[deviceId]);
    const nextPatch = computeGrinderSnapshotPatch(state.basePatch, snapshotIndex);

    if (!nextPatch) {
        return null;
    }

    grinderStore.set({
        ...instances,
        [deviceId]: {
            ...state,
            patch: nextPatch,
            basePatch: {
                ...state.basePatch,
                activeSnapshot: snapshotIndex,
            },
        },
    });

    return nextPatch;
}
