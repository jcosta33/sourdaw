import { resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';

import { modulationStore } from '../../stores/modulationStore';

import { resolveModulationBinding } from './resolveModulationBinding';

type Mapping = NonNullable<typeof modulationStore.value>['modulators'][number]['mappings'][number];

function matchesMapping(mapping: Mapping, trackId: string, deviceId: string, paramId: string): boolean {
    return (
        mapping.targetTrackId === trackId && mapping.targetDeviceId === deviceId && mapping.targetParamId === paramId
    );
}

function isEligibleMapping(mapping: Mapping, trackId: string, deviceId: string, paramId: string): boolean {
    if (!matchesMapping(mapping, trackId, deviceId, paramId)) {
        return false;
    }
    const binding = resolveModulationBinding(mapping);
    const owner = resolveEligibleDeviceWriteTarget(deviceId);
    return binding?.deviceType === 'gluten' && owner.status === 'eligible' && owner.trackId === trackId;
}

export function isGlutenLeafModulated(trackId: string, deviceId: string, paramId: string): boolean {
    if (paramId !== 'amount' && paramId !== 'threshold' && paramId !== 'ratio') {
        return false;
    }
    for (const modulator of modulationStore.value?.modulators ?? []) {
        if (!modulator.enabled) {
            continue;
        }
        for (const mapping of modulator.mappings) {
            if (isEligibleMapping(mapping, trackId, deviceId, paramId)) {
                return true;
            }
        }
    }
    return false;
}
