import { loopStationStore } from '../../stores/loopStationStore';

import { executeLoopSlotGesture } from './executeLoopSlotGesture';

export function clearSlot(slotId: string): Promise<void> {
    const slot = loopStationStore.value?.slots.find((candidate) => candidate.id === slotId);
    if (!slot) {
        return Promise.resolve();
    }
    const expectedBufferId = slot.audioBufferId;
    const payload: Parameters<typeof executeLoopSlotGesture>[0] = { kind: 'clear', slotId };
    if (expectedBufferId !== undefined) {
        payload.expectedBufferId = expectedBufferId;
    }
    return executeLoopSlotGesture(payload);
}
