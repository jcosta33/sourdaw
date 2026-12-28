import { cancelModulationRedelivery } from '#/modules/Automation/useCases';

import { glutenRecoveryState } from './nativeGlutenRecoveryState';
import { retireGlutenRecoveryObserver as retireObserver } from './retireGlutenRecoveryObserver';

export function resetGlutenModulationRecovery(): void {
    for (const { leaf } of glutenRecoveryState.pending.values()) {
        cancelModulationRedelivery(leaf.trackId, leaf.deviceId, leaf.parameterId);
    }
    glutenRecoveryState.pending.clear();
    retireObserver();
    glutenRecoveryState.witness = null;
}
