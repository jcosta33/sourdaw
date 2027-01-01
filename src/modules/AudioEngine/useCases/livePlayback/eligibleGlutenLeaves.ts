import { type AudioGraphDeviceParameterTarget } from '../../models/AudioGraphBackend';
import { nativeGlutenModulation } from '../../ports/nativeGlutenModulation';
import { deviceTypeOnStrip } from '../deviceControls/deviceTypeOnStrip';

import { isDeviceCarriedByNativeSession } from './isDeviceCarriedByNativeSession';
import { isNativeGlutenAutomationLeaf } from './isNativeGlutenAutomationLeaf';

export function eligibleGlutenLeaves(
    trackId: string,
    deviceId: string,
    values: Readonly<Record<string, number>>
): AudioGraphDeviceParameterTarget[] {
    if (!isDeviceCarriedByNativeSession(trackId, deviceId, 'signal-path')) {
        return [];
    }
    return Object.keys(values)
        .filter(
            (paramId) =>
                isNativeGlutenAutomationLeaf(deviceTypeOnStrip(trackId, deviceId), paramId) &&
                nativeGlutenModulation.read('eligibleGlutenLeaves').isOwned(trackId, deviceId, paramId)
        )
        .map((parameterId) => ({ kind: 'device-parameter', trackId, deviceId, parameterId }));
}
