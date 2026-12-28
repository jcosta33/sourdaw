import { isGlutenLeafModulated } from '#/modules/Automation/useCases';

import { type AudioGraphDeviceParameterTarget } from '../../models/AudioGraphBackend';

import { isDeviceCarriedByNativeSession } from './isDeviceCarriedByNativeSession';

export function eligibleGlutenLeaves(
    trackId: string,
    deviceId: string,
    values: Readonly<Record<string, number>>
): AudioGraphDeviceParameterTarget[] {
    if (!isDeviceCarriedByNativeSession(trackId, deviceId, 'signal-path')) {
        return [];
    }
    return Object.keys(values)
        .filter((paramId) => isGlutenLeafModulated(trackId, deviceId, paramId))
        .map((parameterId) => ({ kind: 'device-parameter', trackId, deviceId, parameterId }));
}
