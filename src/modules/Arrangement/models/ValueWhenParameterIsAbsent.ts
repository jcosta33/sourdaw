import { getBacteriaBandBareParameterId } from '#/utils/bacteriaParameterReplay';

import { clampDeviceParameterValue, findDeviceParameterDefault } from './DeviceParameterLaw';
import { type Device } from './Track';

type ParameterHolder = Pick<Device, 'type' | 'parameterValues'>;

/** A Bacteria band without its own value plays the device-wide one, held to that parameter's law. */
function bacteriaDeviceWideValue(device: ParameterHolder, paramId: string): number | undefined {
    const bareId = getBacteriaBandBareParameterId(paramId);
    if (bareId === undefined) {
        return undefined;
    }
    const value = device.parameterValues[bareId];
    if (value === undefined || !Number.isFinite(value)) {
        return undefined;
    }
    return clampDeviceParameterValue({ deviceType: device.type, paramId: bareId, value });
}

export function valueWhenParameterIsAbsent(device: ParameterHolder, paramId: string): number | undefined {
    const legacyMaster =
        device.type === 'levain' && paramId === 'masterGain' ? device.parameterValues.master_gain : undefined;
    if (legacyMaster !== undefined && Number.isFinite(legacyMaster)) {
        return clampDeviceParameterValue({ deviceType: device.type, paramId, value: legacyMaster });
    }
    if (device.type === 'bacteria') {
        const deviceWide = bacteriaDeviceWideValue(device, paramId);
        if (deviceWide !== undefined) {
            return deviceWide;
        }
    }
    return findDeviceParameterDefault({ deviceType: device.type, paramId });
}
