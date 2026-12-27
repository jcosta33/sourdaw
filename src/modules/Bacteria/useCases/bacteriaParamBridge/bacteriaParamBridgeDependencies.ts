import { resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';
import { updateDeviceParam, updateDevicePatch } from '#/modules/AudioEngine/useCases';

import { bacteriaParameterPersistencePort } from '../bacteriaParameterPersistencePort';

export const bacteriaParamBridgeDependencies = {
    updateDeviceParam,
    updateDevicePatch,
    persistDeviceParam: bacteriaParameterPersistencePort.write,
    resolveEligibleDeviceWriteTarget,
} as const;
