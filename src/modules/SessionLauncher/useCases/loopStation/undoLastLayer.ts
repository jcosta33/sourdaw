import { loopStationStore } from '../../stores/loopStationStore';

import { stopLoopSlotAudio } from './stopLoopSlotAudio';

export function undoLastLayer(slotId: string): void {
    const state = loopStationStore.value;
    const slot = state?.slots.find((candidate) => candidate.id === slotId);
    if (!state || !slot || slot.overdubHistory || slot.layers.length === 0 || slot.layers.at(-1)?.mixedOverdub) {
        return;
    }
    const layers = slot.layers.slice(0, -1);
    if (layers.length > 0) {
        loopStationStore.set({
            ...state,
            slots: state.slots.map((candidate) => (candidate === slot ? { ...slot, layers } : candidate)),
        });
        return;
    }
    stopLoopSlotAudio(slotId, true);
    const { audioBufferId: _bufferId, ...metadata } = slot;
    loopStationStore.set({
        ...state,
        slots: state.slots.map((candidate) =>
            candidate === slot ? { ...metadata, layers, state: 'empty' as const } : candidate
        ),
    });
}
