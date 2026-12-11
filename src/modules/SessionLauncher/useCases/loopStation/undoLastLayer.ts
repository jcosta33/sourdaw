import { loopStationStore } from '../../stores/loopStationStore';

import { stopLoopSlotAudio } from './stopLoopSlotAudio';

export function undoLastLayer(slotId: string): void {
    const state = loopStationStore.value;
    if (!state) {
        return;
    }
    loopStationStore.set({
        ...state,
        slots: state.slots.map((state1) => {
            if (state1.id !== slotId || state1.layers.length === 0) {
                return state1;
            }
            if (state1.layers.at(-1)?.mixedOverdub) {
                return state1;
            }
            const layers = state1.layers.slice(0, -1);
            if (layers.length > 0) {
                return { ...state1, layers };
            }
            stopLoopSlotAudio(slotId, true);
            const { audioBufferId: _bufferId, ...metadata } = state1;
            return { ...metadata, layers, state: 'empty' as const };
        }),
    });
}
