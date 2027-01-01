import { createDeviceParameterControl } from '#/modules/Arrangement/useCases';
import { captureDeviceParameterRuntimeWriteAuthority } from '#/modules/AudioEngine/useCases';

import { defaultLevainState } from '../../stores/levainStore';
import { findProjectLevainDevice } from '../findProjectLevainDevice';
import { hydrateLevainStateFromDevice } from '../hydrateLevainStateFromDevice';
import {
    clampLevainMacroValue,
    LEVAIN_MACRO_DEFAULTS,
    LEVAIN_MACRO_PARAM_IDS,
    readSavedLevainMacro,
} from '../levainMacros';

import { levainBridge } from './levainBridge';

/** Create an undoable, live-previewing device parameter control for one Levain performance knob. */
export function createLevainMacroControl(deviceId: string, index: number, showPreview: (value?: number) => void) {
    const paramId = LEVAIN_MACRO_PARAM_IDS[index] ?? 'macroDynamics';
    const defaultValue = LEVAIN_MACRO_DEFAULTS[index] ?? 0.5;
    const label = defaultLevainState.patch.macroLabels[index] ?? paramId;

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
            showPreview(value);
            if (value !== undefined) {
                levainBridge().applyMacroToEngine(deviceId, index, value);
                return;
            }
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
    );

    return {
        ...control,
        change: (value: number, transient?: boolean) => {
            control.change(Number.isFinite(value) ? clampLevainMacroValue(value) : value, transient);
        },
    };
}
