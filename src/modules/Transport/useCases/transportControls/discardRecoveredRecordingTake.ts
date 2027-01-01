import { discardRecoverableRecording } from '#/modules/AudioEngine/useCases';

import { recoveredRecordingsStore } from '../../stores/recoveredRecordingsStore';

/** Discard an unfinished recording from OPFS and remove it from `recoveredRecordingsStore` when unlocked. */
export async function discardRecoveredRecordingTake(takeId: string): Promise<boolean> {
    const discarded = await discardRecoverableRecording(takeId);
    if (!discarded) {
        return false;
    }
    recoveredRecordingsStore.update((current) =>
        current ? { ...current, takes: current.takes.filter((item) => item.takeId !== takeId) } : current
    );
    return true;
}
