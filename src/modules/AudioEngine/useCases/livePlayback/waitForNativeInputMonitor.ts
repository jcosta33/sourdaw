import { type AudioGraphApplyResult, type AudioGraphCommand } from '../../models/AudioGraphBackend';
import { type EngineTransportPosition } from '../../models/EngineTransportPosition';
import { getEngineTransportPosition } from '../../repositories/engineTransport/getEngineTransportPosition';
import { readNativeEngineIncarnation } from '../../repositories/nativeEngineIncarnation';

const INPUT_READY_MS = 1_500;
const INPUT_POLL_MS = 16;

export function nativeInputMonitorTrackIds(commands: readonly AudioGraphCommand[]): readonly string[] {
    return commands.flatMap((command) =>
        command.kind === 'set-track-input-monitoring' && command.enabled ? [command.trackId] : []
    );
}

export async function waitForNativeInputMonitor(
    result: AudioGraphApplyResult,
    ownsInput: () => boolean
): Promise<boolean> {
    return waitForNativeMonitorFence(result, ownsInput, (position) => position.inputMonitorReady === true);
}

export async function waitForNativeMonitorFence(
    result: AudioGraphApplyResult,
    ownsInput: () => boolean,
    isReady: (position: EngineTransportPosition) => boolean
): Promise<boolean> {
    if (result.application !== 'applied') {
        return false;
    }
    const incarnation = readNativeEngineIncarnation(result.engineIncarnation);
    const fence = result.admittedBatch;
    if (incarnation === undefined || !isCallbackFence(fence)) {
        return false;
    }
    const deadlineAt = performance.now() + INPUT_READY_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), INPUT_READY_MS);
    });
    try {
        while (performance.now() < deadlineAt && ownsInput()) {
            const position = await Promise.race([getEngineTransportPosition(), deadline]);
            if (!position || position.engineIncarnation !== incarnation) {
                return false;
            }
            if (position.running && position.batchesApplied >= fence && isReady(position)) {
                return ownsInput();
            }
            await new Promise<void>((resolve) => setTimeout(resolve, INPUT_POLL_MS));
        }
        return false;
    } finally {
        clearTimeout(timer);
    }
}

function isCallbackFence(value: number | undefined): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}
