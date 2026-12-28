import { clampDeviceParameterValue, findDeviceParameterDefault } from './DeviceParameterLaw';
import { type Device } from './Track';

export function valueWhenParameterIsAbsent(
    device: Pick<Device, 'type' | 'parameterValues'>,
    paramId: string
): number | undefined {
    const legacyMaster =
        device.type === 'levain' && paramId === 'masterGain' ? device.parameterValues.master_gain : undefined;
    if (legacyMaster !== undefined && Number.isFinite(legacyMaster)) {
        return clampDeviceParameterValue({ deviceType: device.type, paramId, value: legacyMaster });
    }
    return findDeviceParameterDefault({ deviceType: device.type, paramId });
}
