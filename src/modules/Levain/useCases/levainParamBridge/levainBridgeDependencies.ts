import { resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';
import { sendNativeLiveMidiControl, writeNativeBuiltinParameters } from '#/modules/AudioEngine/useCases';

import { setLoadedMicPositions } from '../../stores/levainStore';
import { autoLoadLevainSamples } from '../autoLoadSamples';
import { levainParameterPersistencePort } from '../levainParameterPersistencePort';

export const levainBridgeDependencies = {
    persistDeviceParam: levainParameterPersistencePort.write,
    autoLoadLevainSamples,
    setLoadedMicPositions,
    resolveEligibleDeviceWriteTarget,
    writeNativeBuiltinParameters,
    sendNativeLiveMidiControl,
} as const;
