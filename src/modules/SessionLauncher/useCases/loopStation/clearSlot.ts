import { loopStationStore } from '../../stores/loopStationStore';

import { executeLoopSlotGesture } from './executeLoopSlotGesture';

export function clearSlot(slotId: string): Promise<void> {
    const slot = loopStationStore.value?.slots.find((candidate) => candidate.id === slotId);
    if (!slot) {
        return Promise.resolve();
    }
    const expectedBufferId = slot.audioBufferId;
    return executeLoopSlotGesture({
        kind: 'clear',
        slotId,
        ...(expectedBufferId === undefined ? {} : { expectedBufferId }),
    });
}
