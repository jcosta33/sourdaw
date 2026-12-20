import { type AudioGraphApplyResult } from '../../models/AudioGraphBackend';
import { type EngineTransportPosition } from '../../models/EngineTransportPosition';
import { readNativeEngineIncarnation } from '../../repositories/nativeEngineIncarnation';

import { waitForNativeFence } from './waitForNativeFence';

export async function waitForNativeMonitorFence(
    result: AudioGraphApplyResult,
    ownsInput: () => boolean,
    isReady: (position: EngineTransportPosition) => boolean
): Promise<EngineTransportPosition | null> {
    if (result.application !== 'applied') {
        return null;
    }
    const incarnation = readNativeEngineIncarnation(result.engineIncarnation);
    const fence = result.admittedBatch;
    if (incarnation === undefined) {
        return null;
    }
    return waitForNativeFence({ fence, incarnation, ownsInput, isReady });
}
