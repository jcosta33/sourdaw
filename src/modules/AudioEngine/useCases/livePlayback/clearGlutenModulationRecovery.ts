import { cancelModulationRedelivery } from '#/modules/Automation/useCases';

import { type AudioGraphDeviceParameterTarget } from '../../models/AudioGraphBackend';

import { glutenRecoveryKey as key } from './glutenRecoveryKey';
import { glutenRecoveryState } from './nativeGlutenRecoveryState';
import { retireGlutenRecoveryObserver as retireObserver } from './retireGlutenRecoveryObserver';

export function clearGlutenModulationRecovery(leaf: AudioGraphDeviceParameterTarget): void {
    glutenRecoveryState.pending.delete(key(leaf));
    retireObserver();
    cancelModulationRedelivery(leaf.trackId, leaf.deviceId, leaf.parameterId);
}
