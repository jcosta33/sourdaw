import { executeAppAction } from '#/modules/Command/useCases';

import { getLevainMacroIndex, LEVAIN_MACRO_DEFAULTS, type LevainMacroParamId } from '../models/LevainMacros';

import { findProjectLevainDevice } from './findProjectLevainDevice';

const inFlightClears = new Set<string>();

/** Clear a saved macro override when a granular detailed control takes precedence. */
export function clearSavedLevainMacro(deviceId: string, paramId: LevainMacroParamId): boolean {
    const device = findProjectLevainDevice(deviceId);
    if (!device || !Object.hasOwn(device.parameterValues, paramId)) {
        return false;
    }
    const expectedValue = device.parameterValues[paramId];
    if (expectedValue === undefined) {
        return false;
    }
    const key = `${deviceId}:${paramId}`;
    if (inFlightClears.has(key)) {
        return true;
    }
    const index = getLevainMacroIndex(paramId);
    inFlightClears.add(key);
    void executeAppAction(
        {
            type: 'setDeviceParameter',
            payload: {
                deviceId,
                paramId,
                value: LEVAIN_MACRO_DEFAULTS[index] ?? 0.5,
                deleteParameter: true,
                expectedValuePresent: true,
                expectedValue,
            },
        },
        { skipUndo: true, skipMacroRecording: true }
    ).finally(() => {
        inFlightClears.delete(key);
    });
    return true;
}
