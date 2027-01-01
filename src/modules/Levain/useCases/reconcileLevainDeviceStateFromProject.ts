import { trackStore, type Device } from '#/modules/Arrangement/stores';

import { fromLevainDeviceState } from '../models/LevainDeviceState';
import { createDefaultPatch } from '../models/LevainPatch';
import { defaultLevainState, levainStore, setLevainParam, setMacro, type LevainState } from '../stores/levainStore';

import { hydrateLevainPatchFromParameterValues } from './hydrateLevainPatchFromParameterValues';
import { hydrateLevainStateFromDevice } from './hydrateLevainStateFromDevice';
import {
    LEVAIN_MACRO_PARAM_IDS,
    type LevainMacroParamId,
    readSavedLevainMacros,
} from './levainMacros';
import { applyPatchToEngine } from './levainParamBridge/applyPatchToEngine';
import { levainBridge } from './levainParamBridge/levainBridge';
import { loadSamplesForInstrument } from './levainParamBridge/loadSamplesForInstrument';
import { setLevainParamWithAudio } from './levainParamBridge/setLevainParamWithAudio';
import { readLevainMasterGain } from './readLevainMasterGain';

const lastSeenSavedMacros = new Map<string, Partial<Record<LevainMacroParamId, number>>>();

function projectInstrumentPatch(device: Device, state: LevainState, bankChanged: boolean): void {
    const projected = hydrateLevainStateFromDevice(device);
    const instances = levainStore.value ?? {};
    levainStore.set({
        ...instances,
        [device.id]: {
            ...state,
            patch: projected.patch,
            uiLevel: projected.uiLevel,
            currentArticulationDisplay: projected.currentArticulationDisplay,
        },
    });
    lastSeenSavedMacros.set(device.id, readSavedLevainMacros(device.parameterValues));
    if (bankChanged) {
        applyPatchToEngine(device.id, projected.patch, device.parameterValues);
        loadSamplesForInstrument(device.id, projected.patch.instrumentId);
    } else {
        applyPatchToEngine(device.id, projected.patch, device.parameterValues, { applyLoadedSpace: true });
    }
}

function projectMacros(device: Device, state: LevainState): void {
    const previousSaved = lastSeenSavedMacros.get(device.id);
    const currentSaved = readSavedLevainMacros(device.parameterValues);
    lastSeenSavedMacros.set(device.id, currentSaved);
    const projected = hydrateLevainPatchFromParameterValues({
        patch: createDefaultPatch(state.patch.instrumentId),
        parameterValues: device.parameterValues,
    });
    for (const [index, paramId] of LEVAIN_MACRO_PARAM_IDS.entries()) {
        const savedValue = currentSaved[paramId];
        if (savedValue !== undefined) {
            if (state.patch.macros[index] !== savedValue) {
                setMacro(device.id, index, savedValue);
                levainBridge().applyMacroToEngine(device.id, index, savedValue);
            }
            continue;
        }
        const wasSaved = previousSaved?.[paramId] !== undefined;
        if (!wasSaved) {
            continue;
        }
        const defaultValue = projected.macros[index] ?? 0.5;
        if (state.patch.macros[index] !== defaultValue) {
            setMacro(device.id, index, defaultValue);
        }
        levainBridge().restoreAbsentMacroToEngine(device.id, index, projected, device.parameterValues);
    }
}

function projectMasterGain(device: Device): void {
    const gain = readLevainMasterGain(device.parameterValues, defaultLevainState.patch.masterGain);
    if (levainStore.value?.[device.id]?.patch.masterGain !== gain && !levainBridge().isMasterGainQueued(device.id)) {
        setLevainParam(device.id, 'masterGain', gain);
    }
}

function projectSameBankIdentity(
    deviceId: string,
    state: LevainState,
    identity: ReturnType<typeof fromLevainDeviceState>
): void {
    const uiLevel = identity?.disclosureTier === 'expert' ? 6 : 1;
    if (state.uiLevel !== uiLevel) {
        levainStore.set({ ...levainStore.value, [deviceId]: { ...state, uiLevel } });
    }
    const articulation = identity?.currentArticulation ?? defaultLevainState.patch.currentArticulation;
    if (state.patch.currentArticulation !== articulation) {
        setLevainParamWithAudio(deviceId, 'currentArticulation', articulation);
    }
}

function readRegisteredLevain(deviceId: string): { device: Device; state: LevainState } | null {
    const owner = trackStore.value?.tracks.find(({ devices }) => devices.some(({ id }) => id === deviceId));
    if (!owner || owner.frozen) {
        return null;
    }
    const device = owner.devices.find(({ id }) => id === deviceId);
    const state = levainStore.value?.[deviceId];
    if (device?.type !== 'levain' || !state) {
        return null;
    }
    return { device, state };
}

/** Reflect committed identity in the registered session. Only a Browse edit resets the stored settings. */
export function reconcileLevainDeviceStateFromProject(deviceId: string, { projectPatch = false } = {}): void {
    const registered = readRegisteredLevain(deviceId);
    if (!registered) {
        if (!levainStore.value?.[deviceId]) {
            lastSeenSavedMacros.delete(deviceId);
        }
        return;
    }
    const { device, state } = registered;
    const identity = fromLevainDeviceState(device.deviceState);
    if (!identity && device.deviceState !== undefined) {
        projectMasterGain(device);
        return;
    }

    const bankChanged = state.patch.instrumentId !== (identity?.instrumentId ?? defaultLevainState.patch.instrumentId);
    if (projectPatch || bankChanged) {
        projectInstrumentPatch(device, state, bankChanged);
        return;
    }

    projectSameBankIdentity(deviceId, state, identity);
    projectMasterGain(device);
    projectMacros(device, state);
}
