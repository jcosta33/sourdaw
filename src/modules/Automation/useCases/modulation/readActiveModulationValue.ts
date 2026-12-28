import { modulationStore } from '../../stores/modulationStore';

import { readAppliedModulationValue } from './readAppliedModulationValue';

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
