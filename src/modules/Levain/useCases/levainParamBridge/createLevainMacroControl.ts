import { createDeviceParameterControl } from '#/modules/Arrangement/useCases';
import { captureDeviceParameterRuntimeWriteAuthority } from '#/modules/AudioEngine/useCases';

import {
    clampLevainMacroValue,
    LEVAIN_MACRO_DEFAULTS,
    LEVAIN_MACRO_PARAM_IDS,
    readSavedLevainMacro,
} from '../../models/LevainMacros';
import { defaultLevainState } from '../../stores/levainStore';
import { findProjectLevainDevice } from '../findProjectLevainDevice';
import { hydrateLevainStateFromDevice } from '../hydrateLevainStateFromDevice';

import { levainBridge } from './levainBridge';

/** Create an undoable, live-previewing device parameter control for one Levain performance knob. */
export function createLevainMacroControl(deviceId: string, index: number, showPreview: (value?: number) => void) {
    const paramId = LEVAIN_MACRO_PARAM_IDS[index] ?? 'macroDynamics';
    const defaultValue = LEVAIN_MACRO_DEFAULTS[index] ?? 0.5;
    const label = defaultLevainState.patch.macroLabels[index] ?? paramId;
    let previewActive = false;

    function restoreCommittedEngineState(): void {
        const device = findProjectLevainDevice(deviceId);
        const savedParameters = device?.parameterValues ?? {};
        const savedValue = readSavedLevainMacro(savedParameters, paramId);
        if (savedValue !== undefined) {
            levainBridge().applyMacroToEngine(deviceId, index, savedValue);
            return;
        }
        const hydrated = hydrateLevainStateFromDevice({
            deviceState: device?.deviceState,
            parameterValues: savedParameters,
        });
        levainBridge().restoreAbsentMacroToEngine(deviceId, index, hydrated.patch, savedParameters);
    }

    const control = createDeviceParameterControl(
        deviceId,
        {
            deviceType: 'levain',
            id: paramId,
            defaultValue,
            captureRuntimeAuthority: captureDeviceParameterRuntimeWriteAuthority,
            failureMessage: `Unable to change Levain ${label}`,
            cancelQueuedWrite: () => undefined,
        },
        (value) => {
            previewActive = value !== undefined;
            levainBridge().setMacroPreviewActive(deviceId, index, previewActive);
            showPreview(value);
            if (value !== undefined) {
                levainBridge().applyMacroToEngine(deviceId, index, value);
                return;
            }
            restoreCommittedEngineState();
        }
    );

    return {
        ...control,
        connect() {
            const disconnectControl = control.connect();
            return () => {
                disconnectControl();
                if (previewActive) {
                    previewActive = false;
                    levainBridge().setMacroPreviewActive(deviceId, index, false);
                    showPreview(undefined);
                    restoreCommittedEngineState();
                }
            };
        },
        change: (value: number, transient?: boolean) => {
            control.change(Number.isFinite(value) ? clampLevainMacroValue(value) : value, transient);
        },
    };
}
