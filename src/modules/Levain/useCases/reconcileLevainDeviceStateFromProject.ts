import { trackStore, type Device } from '#/modules/Arrangement/stores';

import { fromLevainDeviceState } from '../models/LevainDeviceState';
import { LEVAIN_MACRO_PARAM_IDS, readSavedLevainMacros } from '../models/LevainMacros';
import { createDefaultPatch } from '../models/LevainPatch';
import {
    clearObservedSavedMacros,
    readObservedSavedMacros,
    recordObservedSavedMacros,
} from '../stores/levainObservedSavedMacros';
import { defaultLevainState, levainStore, setLevainParam, setMacro, type LevainState } from '../stores/levainStore';

import { hydrateLevainPatchFromParameterValues } from './hydrateLevainPatchFromParameterValues';
import { hydrateLevainStateFromDevice } from './hydrateLevainStateFromDevice';
import { applyPatchToEngine } from './levainParamBridge/applyPatchToEngine';
import { levainBridge } from './levainParamBridge/levainBridge';
import { loadSamplesForInstrument } from './levainParamBridge/loadSamplesForInstrument';
import { setLevainParamWithAudio } from './levainParamBridge/setLevainParamWithAudio';
import { readLevainMasterGain } from './readLevainMasterGain';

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
    recordObservedSavedMacros(device.id, readSavedLevainMacros(device.parameterValues));
    if (bankChanged) {
        applyPatchToEngine(device.id, projected.patch, device.parameterValues);
        loadSamplesForInstrument(device.id, projected.patch.instrumentId);
    } else {
        applyPatchToEngine(device.id, projected.patch, device.parameterValues, { applyLoadedSpace: true });
    }
}

function projectMacros(device: Device, state: LevainState): void {
    const previousSaved = readObservedSavedMacros(device.id);
    const currentSaved = readSavedLevainMacros(device.parameterValues);
    recordObservedSavedMacros(device.id, currentSaved);
    const projected = hydrateLevainPatchFromParameterValues({
        patch: createDefaultPatch(state.patch.instrumentId),
        parameterValues: device.parameterValues,
    });
    const bridge = levainBridge();
    for (const [index, paramId] of LEVAIN_MACRO_PARAM_IDS.entries()) {
        const savedValue = currentSaved[paramId];
        if (savedValue !== undefined) {
            if (state.patch.macros[index] !== savedValue) {
                setMacro(device.id, index, savedValue);
                if (!bridge.isMacroPreviewActive(device.id, index)) {
                    bridge.applyMacroToEngine(device.id, index, savedValue);
                }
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
        if (!bridge.isMacroPreviewActive(device.id, index)) {
            bridge.restoreAbsentMacroToEngine(device.id, index, projected, device.parameterValues);
        }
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
            clearObservedSavedMacros(deviceId);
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
