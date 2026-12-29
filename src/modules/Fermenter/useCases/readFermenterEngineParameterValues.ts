import { FERMENTER_PARAMS } from '../models/FermenterPatch';
import { fromFermenterDeviceState, readFermenterPatchFromProjectDevice } from '../models/FermenterPatchState';

type FermenterProjectDevice = {
    parameterValues?: Readonly<Record<string, number>>;
    deviceState?: unknown;
};

/**
 * The complete flat numeric record an engine needs for a Fermenter device,
 * resolved from the same panel law the patch hydration reads. Project truth
 * may hold only the values that differ from the panel defaults.
 */
export function readFermenterEngineParameterValues(device: FermenterProjectDevice): Readonly<Record<string, number>> {
    const parameterValues: Readonly<Record<string, number>> = device.parameterValues ?? {};
    const patch = readFermenterPatchFromProjectDevice({
        parameterValues,
        deviceState: device.deviceState,
    });

    const values: Record<string, number> = {};
    for (const [key, value] of Object.entries(patch)) {
        if (key === 'version') {
            continue;
        }
        if (typeof value === 'number') {
            values[key] = value;
        }
    }
    for (const [index, value] of patch.macros.entries()) {
        values[`macro${index}`] = value;
    }
    return values;
}

export function readFermenterAutomationParameterValues(
    device: FermenterProjectDevice
): Readonly<Record<string, number>> | null {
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
