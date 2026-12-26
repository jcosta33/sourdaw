import { resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';

import { modulationStore } from '../../stores/modulationStore';

import { appliedModulationValues } from './modulationSlewState';

export function readAppliedModulationValue(trackId: string, deviceId: string, parameterId: string): number | undefined {
    const owner = resolveEligibleDeviceWriteTarget(deviceId);
    if (owner.status !== 'eligible' || owner.trackId !== trackId) {
        return undefined;
    }
    return appliedModulationValues.get(`${trackId} ${deviceId} ${parameterId}`);
}

export function readActiveModulationValue(trackId: string, deviceId: string, parameterId: string): number | undefined {
    const active = modulationStore.value?.modulators.some(
        (modulator) =>
            modulator.enabled &&
            modulator.mappings.some(
                (mapping) =>
                    mapping.targetTrackId === trackId &&
                    mapping.targetDeviceId === deviceId &&
                    mapping.targetParamId === parameterId
            )
    );
    return active ? readAppliedModulationValue(trackId, deviceId, parameterId) : undefined;
}
