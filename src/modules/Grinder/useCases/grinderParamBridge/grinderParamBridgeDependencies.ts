import { trackStore, type Track, resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';
import { updateDeviceParam, updateDevicePatch } from '#/modules/AudioEngine/useCases';

import { grinderParameterPersistencePort } from '../grinderParameterPersistencePort';

function getAllTracks(): Track[] {
    return trackStore.value?.tracks ?? [];
}

export const grinderParamBridgeDependencies = {
    getAllTracks,
    updateDeviceParam,
    updateDevicePatch,
    persistDeviceParam: grinderParameterPersistencePort.write,
    resolveEligibleDeviceWriteTarget,
} as const;
