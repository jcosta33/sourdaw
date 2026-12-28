import { loopStationStore } from '../../stores/loopStationStore';

import { loopSlotAudio } from './loopSlotAudio';
import { stopLoopSlotAudio } from './stopLoopSlotAudio';

export function resetLoopStationForProject(): void {
    for (const slotId of loopSlotAudio.keys()) {
        stopLoopSlotAudio(slotId, true);
    }
    const state = loopStationStore.value;
    if (state) {
        loopStationStore.set({ ...state, slots: [], activeScene: 0 });
    }
}
