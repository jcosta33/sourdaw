import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { trackStore } from '#/modules/Arrangement/stores';

import { DEFAULT_PATCH, type FermenterPatch } from '../../models/FermenterPatch';
import {
    cloneFermenterPatch,
    fermenterPatchesEqual,
    fromFermenterDeviceState,
    readFermenterPatchFromProjectDevice,
    toFermenterDeviceState,
    type FermenterDeviceStateChunk,
} from '../../models/FermenterPatchState';
import { fermenterStore, getFermenterState, type FermenterState } from '../../stores/fermenterStore';
import { applyFermenterMacroMapping } from '../../useCases/applyFermenterMacroMapping';
import { commitFermenterPatch } from '../../useCases/commitFermenterPatch';
import { loadFermenterPatchWithAudio } from '../../useCases/fermenterParamBridge/loadFermenterPatchWithAudio';
import { setFermenterParamWithAudio } from '../../useCases/fermenterParamBridge/setFermenterParamWithAudio';
import { resolveFermenterPresetPatch } from '../../useCases/fermenterPatchOperations';
import { findFermenterPresetId } from '../../useCases/findFermenterPresetId';
import { hydrateFermenterFromProject } from '../../useCases/hydrateFermenterFromProject';
import { isLocalFermenterPatchWrite } from '../../useCases/isLocalFermenterPatchWrite';
import { randomizeFermenterPatch } from '../../useCases/randomizeFermenterPatch';
import { readFermenterPatchOwner } from '../../useCases/readFermenterPatchOwner';
import { readFermenterRemountKey } from '../../useCases/readFermenterRemountKey';
import { selectFermenterFilterChoice } from '../../useCases/selectFermenterFilterChoice';
import { selectFermenterOscillatorEngine } from '../../useCases/selectFermenterOscillatorEngine';
import { subscribeToFermenterPatchOwner } from '../../useCases/subscribeToFermenterPatchOwner';

import type { FermenterUserPatchesModel } from './useFermenterUserPatches';

type FermenterUserPatches = FermenterUserPatchesModel['userPatches'];

type AuditionSlot = {
    patch: FermenterPatch;
    referencePatch: FermenterPatch;
    presetId: string | null;
};

type AuditionSession = {
    a: AuditionSlot;
    b: AuditionSlot;
    active: 'a' | 'b';
};

type FermenterHydratedOwner = { deviceId: string; patchOwner: string | null };

type FermenterSessionContext = {
    deviceId: string;
    state: FermenterSessionState;
    userPatches: FermenterUserPatches;
};

function useFermenterPatchSource(deviceId: string) {
    const projectDevice = useStoreSelector(trackStore, (state) =>
        (state?.tracks ?? []).flatMap((track) => track.devices).find((device) => device.id === deviceId)
    );
    const projectParameterValues = projectDevice?.parameterValues;
    const projectDeviceState = projectDevice?.deviceState;
    const patchOwner = useSyncExternalStore(subscribeToFermenterPatchOwner, () => readFermenterPatchOwner(deviceId));
    const remountKey = useSyncExternalStore(subscribeToFermenterPatchOwner, () => readFermenterRemountKey(deviceId));

    useEffect(() => {
        hydrateFermenterFromProject(deviceId);
    }, [deviceId, projectParameterValues, projectDeviceState]);

    const patch = useStoreSelector(
        fermenterStore,
        (state: Record<string, FermenterState> | null) => state?.[deviceId]?.patch ?? getFermenterState(deviceId).patch
    );

    return { patch, projectDeviceState, patchOwner, remountKey };
}

type FermenterPatchSource = ReturnType<typeof useFermenterPatchSource>;

type FermenterSessionState = {
    referencePatch: FermenterPatch;
    setReferencePatch: (value: FermenterPatch) => void;
    referencePatchRef: { current: FermenterPatch };
    auditionSession: AuditionSession | null;
    setAuditionSession: (value: AuditionSession | null) => void;
    auditionSessionRef: { current: AuditionSession | null };
    currentPresetId: string | null;
    setCurrentPresetId: (value: string | null) => void;
    localCommitRef: { current: FermenterDeviceStateChunk | null };
    observedLocalCommitRef: { current: boolean };
    hydratedOwnerRef: { current: FermenterHydratedOwner | null };
    patchOperationRef: { current: number };
    waveformOperationRef: { current: number | null };
};

function updateFermenterReference(state: FermenterSessionState, value: FermenterPatch): void {
    const next = cloneFermenterPatch(value);
    state.referencePatchRef.current = next;
    state.setReferencePatch(next);
}

function updateFermenterSession(state: FermenterSessionState, value: AuditionSession | null): void {
    state.auditionSessionRef.current = value;
    state.setAuditionSession(value);
}

function restoreFermenterProjectReference(
    state: FermenterSessionState,
    value: FermenterPatch,
    userPatches: FermenterUserPatches
): void {
    updateFermenterReference(state, value);
    updateFermenterSession(state, null);
    state.setCurrentPresetId(findFermenterPresetId(value, userPatches));
}

function hasFermenterOwnerChanged(
    previousOwner: FermenterHydratedOwner | null,
    deviceId: string,
    patchOwner: string | null
): boolean {
    return previousOwner === null || previousOwner.deviceId !== deviceId || previousOwner.patchOwner !== patchOwner;
}

function readAuthoritativeFermenterPatch(deviceId: string, hydrated: FermenterPatch): FermenterPatch {
    const currentDevice = (trackStore.value?.tracks ?? [])
        .flatMap((track) => track.devices)
        .find((device) => device.id === deviceId);
    if (currentDevice?.type === 'fermenter') {
        return readFermenterPatchFromProjectDevice(currentDevice);
    }
    return hydrated;
}

/**
 * Reconcile the visible patch with project truth.
 *
 * The panel owns the A/B session; this reconciliation decides whether an
 * incoming project patch is the echo of a local commit or an external restore,
 * and resets the session only when the owning project/device truly changed.
 */
function reconcileFermenterProject(
    deviceId: string,
    source: FermenterPatchSource,
    state: FermenterSessionState,
    userPatches: FermenterUserPatches
): void {
    const previousOwner = state.hydratedOwnerRef.current;
    const ownerChanged = hasFermenterOwnerChanged(previousOwner, deviceId, source.patchOwner);
    state.hydratedOwnerRef.current = { deviceId, patchOwner: source.patchOwner };
    if (ownerChanged) {
        state.patchOperationRef.current += 1;
        state.localCommitRef.current = null;
        state.observedLocalCommitRef.current = false;
    }
    const hydrated = hydrateFermenterFromProject(deviceId);
    if (!hydrated) {
        if (ownerChanged) {
            updateFermenterSession(state, null);
            state.setCurrentPresetId(null);
        }
        return;
    }
    const authoritative = readAuthoritativeFermenterPatch(deviceId, hydrated);
    if (ownerChanged) {
        restoreFermenterProjectReference(state, hydrated, userPatches);
        return;
    }
    if (isLocalFermenterPatchWrite(deviceId, hydrated)) {
        return;
    }
    if (state.localCommitRef.current) {
        const localCommit = fromFermenterDeviceState(state.localCommitRef.current);
        if (localCommit && fermenterPatchesEqual(authoritative, localCommit)) {
            state.observedLocalCommitRef.current = true;
            return;
        }
        if (!state.observedLocalCommitRef.current) {
            return;
        }
        state.localCommitRef.current = null;
        state.observedLocalCommitRef.current = false;
    }
    restoreFermenterProjectReference(state, authoritative, userPatches);
}

function useFermenterSessionState(
    deviceId: string,
    source: FermenterPatchSource,
    userPatches: FermenterUserPatches
): FermenterSessionState {
    const [referencePatch, setReferencePatch] = useState(() => cloneFermenterPatch(source.patch));
    const referencePatchRef = useRef(referencePatch);
    const [auditionSession, setAuditionSession] = useState<AuditionSession | null>(null);
    const auditionSessionRef = useRef<AuditionSession | null>(null);
    const [currentPresetId, setCurrentPresetId] = useState<string | null>(null);
    const localCommitRef = useRef<FermenterDeviceStateChunk | null>(null);
    const observedLocalCommitRef = useRef(false);
    const hydratedOwnerRef = useRef<FermenterHydratedOwner | null>(null);
    const patchOperationRef = useRef(0);
    const waveformOperationRef = useRef<number | null>(null);

    const state: FermenterSessionState = {
        referencePatch,
        setReferencePatch,
        referencePatchRef,
        auditionSession,
        setAuditionSession,
        auditionSessionRef,
        currentPresetId,
        setCurrentPresetId,
        localCommitRef,
        observedLocalCommitRef,
        hydratedOwnerRef,
        patchOperationRef,
        waveformOperationRef,
    };

    useEffect(() => {
        reconcileFermenterProject(deviceId, source, state, userPatches);
    }, [deviceId, source.projectDeviceState, source.patchOwner]);

    useEffect(() => {
        if (!auditionSessionRef.current) {
            setCurrentPresetId(findFermenterPresetId(getFermenterState(deviceId).patch, userPatches));
        }
    }, [deviceId, userPatches]);

    return state;
}

async function changeFermenterWaveform(context: FermenterSessionContext, value: number): Promise<void> {
    const { deviceId, state } = context;
    const current = getFermenterState(deviceId).patch;
    if (current.oscWaveform === value && state.waveformOperationRef.current !== state.patchOperationRef.current) {
        return;
    }
    const next = { ...current, oscWaveform: value };
    const operation = ++state.patchOperationRef.current;
    state.waveformOperationRef.current = operation;
    state.localCommitRef.current = current.oscWaveform === value ? null : toFermenterDeviceState(next);
    state.observedLocalCommitRef.current = false;
    const committed = await commitFermenterPatch({ deviceId, patch: next, label: 'Change Fermenter waveform' });
    if (state.waveformOperationRef.current === operation) {
        state.waveformOperationRef.current = null;
    }
    if (state.patchOperationRef.current === operation && !committed) {
        state.localCommitRef.current = null;
        state.observedLocalCommitRef.current = false;
    }
}

function applyFermenterParam(context: FermenterSessionContext, key: string, value: number): void {
    const { deviceId } = context;
    if (key === 'oscEngine') {
        void selectFermenterOscillatorEngine(deviceId, value);
        return;
    }
    if (key === 'filterModel' || key === 'filterMode') {
        void selectFermenterFilterChoice(deviceId, key, value);
        return;
    }
    if (key === 'oscWaveform') {
        void changeFermenterWaveform(context, value);
        return;
    }
    setFermenterParamWithAudio(deviceId, key as keyof FermenterPatch, value);
}

function setFermenterMacro(deviceId: string, patch: FermenterPatch, index: number, value: number): void {
    loadFermenterPatchWithAudio(deviceId, applyFermenterMacroMapping({ patch, index, value }));
}

function setFermenterMacroPad(context: FermenterSessionContext, x: number, y: number): void {
    const { deviceId } = context;
    const current = getFermenterState(deviceId).patch;
    const withBrightness = applyFermenterMacroMapping({ patch: current, index: 0, value: x });
    const withMotion = applyFermenterMacroMapping({ patch: withBrightness, index: 1, value: y });
    loadFermenterPatchWithAudio(deviceId, withMotion);
}

function setFermenterMacroMappings(
    deviceId: string,
    patch: FermenterPatch,
    index: number,
    macroMappings: FermenterPatch['macroMappings']
): void {
    const value = patch.macros[index] ?? 0.5;
    loadFermenterPatchWithAudio(
        deviceId,
        applyFermenterMacroMapping({ patch: { ...patch, macroMappings }, index, value })
    );
}

function saveFermenterActiveSlot(context: FermenterSessionContext): AuditionSession | null {
    const { deviceId, state } = context;
    const current = state.auditionSessionRef.current;
    if (!current) {
        return null;
    }
    const active = current.active;
    const next = {
        ...current,
        [active]: {
            ...current[active],
            patch: cloneFermenterPatch(getFermenterState(deviceId).patch),
        },
    };
    updateFermenterSession(state, next);
    return next;
}

async function applyFermenterCommittedPatch(
    context: FermenterSessionContext,
    value: FermenterPatch,
    label: string,
    comparisonReference?: FermenterPatch
): Promise<boolean> {
    const { deviceId, state } = context;
    const operation = state.patchOperationRef.current + 1;
    state.patchOperationRef.current = operation;
    const next = cloneFermenterPatch(value);
    const unchanged = fermenterPatchesEqual(getFermenterState(deviceId).patch, next);
    updateFermenterReference(state, comparisonReference ?? next);
    if (!unchanged) {
        state.localCommitRef.current = toFermenterDeviceState(next);
        state.observedLocalCommitRef.current = false;
    }
    const committed = await commitFermenterPatch({ deviceId, patch: next, label });
    if (state.patchOperationRef.current !== operation) {
        return false;
    }
    if (!committed) {
        state.localCommitRef.current = null;
        state.observedLocalCommitRef.current = false;
        restoreFermenterProjectReference(state, getFermenterState(deviceId).patch, context.userPatches);
    }
    return committed;
}

function loadFermenterAuditionPreset(context: FermenterSessionContext, presetId: string): void {
    const { deviceId, state } = context;
    const loadedPatch = resolveFermenterPresetPatch(presetId, context.userPatches);
    if (!loadedPatch) {
        return;
    }

    const currentPatch = cloneFermenterPatch(getFermenterState(deviceId).patch);
    const existing = state.auditionSessionRef.current;
    let next: AuditionSession;
    if (existing) {
        const saved = saveFermenterActiveSlot(context) ?? existing;
        next = {
            ...saved,
            b: { patch: loadedPatch, referencePatch: cloneFermenterPatch(loadedPatch), presetId },
            active: 'b',
        };
    } else {
        next = {
            a: {
                patch: currentPatch,
                referencePatch: cloneFermenterPatch(state.referencePatchRef.current),
                presetId: state.currentPresetId,
            },
            b: { patch: loadedPatch, referencePatch: cloneFermenterPatch(loadedPatch), presetId },
            active: 'b',
        };
    }
    updateFermenterSession(state, next);
    state.setCurrentPresetId(presetId);
    void applyFermenterCommittedPatch(context, loadedPatch, 'Audition Fermenter preset');
}

function showFermenterAuditionSlot(context: FermenterSessionContext, active: 'a' | 'b'): void {
    const { state } = context;
    const current = saveFermenterActiveSlot(context);
    if (!current || current.active === active) {
        return;
    }
    const slot = current[active];
    updateFermenterSession(state, { ...current, active });
    state.setCurrentPresetId(slot.presetId);
    void applyFermenterCommittedPatch(
        context,
        slot.patch,
        `Show Fermenter patch ${active.toUpperCase()}`,
        slot.referencePatch
    );
}

function initFermenterPatch(context: FermenterSessionContext): void {
    const { state } = context;
    updateFermenterSession(state, null);
    state.setCurrentPresetId(null);
    void applyFermenterCommittedPatch(context, cloneFermenterPatch(DEFAULT_PATCH), 'Reset Fermenter patch');
}

function applyRandomFermenterPatch(context: FermenterSessionContext): void {
    const { state } = context;
    updateFermenterSession(state, null);
    state.setCurrentPresetId(null);
    void applyFermenterCommittedPatch(context, randomizeFermenterPatch(), 'Randomize Fermenter patch');
}

export function useFermenterPatchSession(deviceId: string, userPatches: FermenterUserPatches) {
    const source = useFermenterPatchSource(deviceId);
    const state = useFermenterSessionState(deviceId, source, userPatches);
    const context: FermenterSessionContext = { deviceId, state, userPatches };
    const patch = source.patch;
    const ownsDevice = (): boolean => readFermenterPatchOwner(deviceId) === source.patchOwner;

    return {
        patch,
        patchOwner: source.patchOwner,
        remountKey: source.remountKey,
        referencePatch: state.referencePatch,
        modified: !fermenterPatchesEqual(patch, state.referencePatch),
        auditionSession: state.auditionSession,
        currentPresetId: state.currentPresetId,
        onParam: (key: string, value: number): void => {
            if (!ownsDevice()) {
                return;
            }
            applyFermenterParam(context, key, value);
        },
        setMacro: (index: number, value: number): void => {
            if (!ownsDevice()) {
                return;
            }
            setFermenterMacro(deviceId, patch, index, value);
        },
        setMacroPad: (x: number, y: number): void => {
            if (!ownsDevice()) {
                return;
            }
            setFermenterMacroPad(context, x, y);
        },
        setMacroMappings: (index: number, macroMappings: FermenterPatch['macroMappings']): void => {
            if (!ownsDevice()) {
                return;
            }
            setFermenterMacroMappings(deviceId, patch, index, macroMappings);
        },
        loadPreset: (presetId: string): void => loadFermenterAuditionPreset(context, presetId),
        showAuditionSlot: (active: 'a' | 'b'): void => showFermenterAuditionSlot(context, active),
        initPatch: (): void => initFermenterPatch(context),
        applyRandomPatch: (): void => applyRandomFermenterPatch(context),
    };
}

export type FermenterPatchSessionModel = ReturnType<typeof useFermenterPatchSession>;
