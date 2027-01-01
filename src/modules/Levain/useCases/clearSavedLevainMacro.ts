import { executeAppAction } from '#/modules/Command/useCases';

import { findProjectLevainDevice } from './findProjectLevainDevice';
import { getLevainMacroIndex, LEVAIN_MACRO_DEFAULTS, type LevainMacroParamId } from './levainMacros';

/** Clear a saved macro override when a granular detailed control takes precedence. */
export function clearSavedLevainMacro(deviceId: string, paramId: LevainMacroParamId): boolean {
    const device = findProjectLevainDevice(deviceId);
    if (!device || !Object.hasOwn(device.parameterValues, paramId)) {
        return false;
    }
    const index = getLevainMacroIndex(paramId);
    void executeAppAction(
        {
            type: 'setDeviceParameter',
            payload: {
                deviceId,
                paramId,
                value: LEVAIN_MACRO_DEFAULTS[index] ?? 0.5,
                deleteParameter: true,
            },
        },
        { skipUndo: true, skipMacroRecording: true }
    );
    return true;
}
