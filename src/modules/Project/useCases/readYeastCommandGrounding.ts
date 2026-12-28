import { yeastGroundingPort } from '../ports/yeastGroundingPort';

import { readYeastDeviceControls } from './readYeastDeviceControls';

/** Internal command preimages from the exact currently owned rack. */
export function readYeastCommandGrounding(deviceId: string) {
    const owner = readYeastDeviceControls(deviceId);
    if (!owner) {
        return null;
    }
    const rack = yeastGroundingPort.read(deviceId);
    if (!rack || rack.deviceId !== deviceId) {
        return null;
    }
    return { ...rack, trackId: owner.trackId, trackFrozen: owner.trackFrozen };
}

export function parseYeastCommandArpPattern(value: unknown) {
    return yeastGroundingPort.parsePattern(value);
}

export function isYeastCommandScalarValue(type: string, id: string, value: number): boolean {
    return yeastGroundingPort.validateScalar(type, id, value);
}
