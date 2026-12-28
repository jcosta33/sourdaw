import { resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';

import { modulationStore } from '../../stores/modulationStore';

import { resolveModulationBinding } from './resolveModulationBinding';

export function isGlutenLeafModulated(trackId: string, deviceId: string, paramId: string): boolean {
    if (paramId !== 'amount' && paramId !== 'threshold' && paramId !== 'ratio') return false;
    for (const modulator of modulationStore.value?.modulators ?? []) {
        if (!modulator.enabled) continue;
        for (const mapping of modulator.mappings) {
            if (
                mapping.targetTrackId !== trackId ||
                mapping.targetDeviceId !== deviceId ||
                mapping.targetParamId !== paramId
            )
                continue;
            const binding = resolveModulationBinding(mapping);
            const owner = resolveEligibleDeviceWriteTarget(deviceId);
            if (binding?.deviceType === 'gluten' && owner.status === 'eligible' && owner.trackId === trackId)
                return true;
        }
    }
    return false;
}
