import { readSavedLevainMacros } from '../models/LevainMacros';
import { defaultLevainState, levainStore, type LevainState } from '../stores/levainStore';

import { findProjectLevainDevice } from './findProjectLevainDevice';
import { hydrateLevainStateFromDevice } from './hydrateLevainStateFromDevice';
import { hydrateLevainStateFromProject } from './hydrateLevainStateFromProject';

type CaptureOfflineLevainInput = {
    deviceId: string;
    device?: Parameters<typeof hydrateLevainStateFromDevice>[0] | null;
    /** Omit to capture session state; null explicitly selects only the supplied device/default. */
    state?: LevainState | null;
};

function resolveCapturedLevainState({ deviceId, device, state }: CaptureOfflineLevainInput): LevainState {
    const session = state === undefined ? levainStore.value?.[deviceId] : state;
    if (session) {
        return session;
    }
    if (device !== undefined) {
        return device === null ? defaultLevainState : hydrateLevainStateFromDevice(device);
    }
    if (state === undefined) {
        return hydrateLevainStateFromProject(deviceId) ?? defaultLevainState;
    }
    return defaultLevainState;
}

function resolveCapturedParameterValues({
    deviceId,
    device,
    state,
}: CaptureOfflineLevainInput): Readonly<Record<string, number>> {
    if (device !== undefined) {
        return device === null ? {} : device.parameterValues;
    }
    if (state === undefined) {
        return findProjectLevainDevice(deviceId)?.parameterValues ?? {};
    }
    return {};
}

/** Capture the instrument identity and patch before any offline setup can yield. */
export function captureOfflineLevain(input: CaptureOfflineLevainInput) {
    const resolvedState = resolveCapturedLevainState(input);
    const savedParameterValues = resolveCapturedParameterValues(input);
    return structuredClone({
        patch: resolvedState.patch,
        savedMacros: readSavedLevainMacros(savedParameterValues),
    });
}
