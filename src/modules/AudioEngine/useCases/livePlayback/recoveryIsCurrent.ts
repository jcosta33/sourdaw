import { isGlutenLeafModulated } from '#/modules/Automation/useCases';

import { type EngineTransportPosition } from '../../models/EngineTransportPosition';

import { authorityIsCurrent } from './authorityIsCurrent';
import { isDeviceCarriedByNativeSession } from './isDeviceCarriedByNativeSession';
import { type Recovery } from './nativeGlutenRecoveryState';

export function recoveryIsCurrent(item: Recovery, reading: EngineTransportPosition, feedEpoch: number): boolean {
    const { leaf } = item;
    return (
        authorityIsCurrent({ backend: item.backend, sessionEpoch: item.sessionEpoch, root: item.root }) &&
        feedEpoch === item.feedEpoch &&
        reading.engineIncarnation === item.incarnation &&
        reading.engineId === item.engineId &&
        isDeviceCarriedByNativeSession(leaf.trackId, leaf.deviceId, 'signal-path') &&
        isGlutenLeafModulated(leaf.trackId, leaf.deviceId, leaf.parameterId)
    );
}
