import { FERMENTER_PARAMS } from '../models/FermenterParams';
import { fromFermenterDeviceState } from '../models/FermenterPatchState';

import { readFermenterEngineParameterValues } from './readFermenterEngineParameterValues';

export function readFermenterAutomationParameterValues(device: {
    parameterValues?: Readonly<Record<string, number>>;
    deviceState?: unknown;
}): Readonly<Record<string, number>> | null {
    if (device.deviceState !== undefined && fromFermenterDeviceState(device.deviceState) === null) {
        return null;
    }
    const values = readFermenterEngineParameterValues(device);
    const declared: Record<string, number> = {};
    for (const parameter of FERMENTER_PARAMS) {
        const value = values[parameter.id];
        if (value !== undefined) {
            declared[parameter.id] = value;
        }
    }
    return declared;
}
