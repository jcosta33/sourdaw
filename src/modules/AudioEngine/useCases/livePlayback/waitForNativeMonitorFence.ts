import { type AudioGraphApplyResult } from '../../models/AudioGraphBackend';
import { type EngineTransportPosition } from '../../models/EngineTransportPosition';
import { getEngineTransportPosition } from '../../repositories/engineTransport/getEngineTransportPosition';
import { readNativeEngineIncarnation } from '../../repositories/nativeEngineIncarnation';

const INPUT_READY_MS = 1_500;
const INPUT_POLL_MS = 16;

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
    if (incarnation === undefined || !isCallbackFence(fence)) {
        return null;
    }
    return waitForNativeFence({ fence, incarnation, ownsInput, isReady });
}

export async function waitForNativeFence(
    input: Readonly<{
        fence: number;
        incarnation: string;
        ownsInput: () => boolean;
        isReady: (position: EngineTransportPosition) => boolean;
    }>
): Promise<EngineTransportPosition | null> {
    const { fence, incarnation, ownsInput, isReady } = input;
    if (!isCallbackFence(fence) || readNativeEngineIncarnation(incarnation) === undefined) {
        return null;
    }
    const deadlineAt = performance.now() + INPUT_READY_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), INPUT_READY_MS);
    });
    try {
        while (performance.now() < deadlineAt && ownsInput()) {
            const position = await Promise.race([getEngineTransportPosition(), deadline]);
            if (!position || position.engineIncarnation !== incarnation) {
                return null;
            }
            if (position.running && position.batchesApplied >= fence && isReady(position)) {
                return ownsInput() ? position : null;
            }
            await new Promise<void>((resolve) => setTimeout(resolve, INPUT_POLL_MS));
        }
        return null;
    } finally {
        clearTimeout(timer);
    }
}

function isCallbackFence(value: number | undefined): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}
