import { type AudioGraphDeviceParameterTarget } from '../../models/AudioGraphBackend';
import { nativeGlutenModulation } from '../../ports/nativeGlutenModulation';

import { glutenRecoveryKey as key } from './glutenRecoveryKey';
import { glutenRecoveryState } from './nativeGlutenRecoveryState';
import { retireGlutenRecoveryObserver as retireObserver } from './retireGlutenRecoveryObserver';

export function clearGlutenModulationRecovery(leaf: AudioGraphDeviceParameterTarget): void {
    glutenRecoveryState.pending.delete(key(leaf));
    retireObserver();
    nativeGlutenModulation.read('clearGlutenModulationRecovery').cancel(leaf.trackId, leaf.deviceId, leaf.parameterId);
}
