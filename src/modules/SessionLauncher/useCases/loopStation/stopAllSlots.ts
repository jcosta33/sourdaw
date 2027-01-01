import { loopStationStore } from '../../stores/loopStationStore';

import { loopSlotAudio } from './loopSlotAudio';
import { stopLoopSlotAudio } from './stopLoopSlotAudio';

export function stopAllSlots(): void {
    for (const slotId of loopSlotAudio.keys()) {
        stopLoopSlotAudio(slotId);
    }
    const state = loopStationStore.value;
    if (!state) {
        return;
    }
    loopStationStore.set({
        ...state,
        slots: state.slots.map((slot) => {
            if (slot.state === 'empty' || slot.state === 'stopped') {
                return slot;
            }
            if (slot.layers.length === 0) {
                const { overdubFeedback: _overdubFeedback, recordedBeatsPerBar: _recordedBeatsPerBar, ...rest } = slot;
                return { ...rest, state: 'empty' as const, lengthBeats: 0 };
            }
            const owner = loopSlotAudio.get(slot.id);
            return {
                ...slot,
                state: 'stopped' as const,
                overdubHistory: owner?.kind === 'loop' ? owner.history?.direction : undefined,
            };
        }),
    });
}
