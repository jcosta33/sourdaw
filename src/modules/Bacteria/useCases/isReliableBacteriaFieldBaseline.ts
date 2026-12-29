import { isRecord } from '#/utils/structuralEquality';

import { isSupportedBacteriaDeviceState } from '../models/isSupportedBacteriaDeviceState';

import { findProjectDeviceState } from './findProjectDeviceState';

export function isReliableBacteriaFieldBaseline(deviceId: string): boolean {
    const chunk = findProjectDeviceState(deviceId);
    if (!isSupportedBacteriaDeviceState(chunk)) {
        return false;
    }
    if (chunk && !isRecord(chunk.data)) {
        return false;
    }
    return true;
}
