import { pushUndoEntry } from '#/modules/Command/useCases';

import { loopStationStore } from '../../stores/loopStationStore';

import { stopLoopSlotAudio } from './stopLoopSlotAudio';

export function clearSlot(slotId: string): void {
    const state = loopStationStore.value;
    const target = state?.slots.find((slot) => slot.id === slotId);
    if (!state || !target) {
        return;
    }

    const { audioBufferId, overdubHistory: _history, ...metadata } = target;
    const cleared = { ...metadata, state: 'empty' as const, layers: [], lengthBeats: 0, loopCount: 0 };
    let restored = target;
    if (audioBufferId) {
        restored = { ...metadata, audioBufferId, state: 'stopped' };
    } else if (target.layers.length === 0) {
        restored = cleared;
    }
    stopLoopSlotAudio(slotId, true);
    loopStationStore.set({ ...state, slots: state.slots.map((slot) => (slot.id === slotId ? cleared : slot)) });

    pushUndoEntry(
        'Clear loop slot',
        () => {
            const current = loopStationStore.value;
            if (current) {
                loopStationStore.set({
                    ...current,
                    slots: current.slots.map((slot) => (slot.id === slotId ? restored : slot)),
                });
            }
        },
        () => {
            const current = loopStationStore.value;
            if (current) {
                stopLoopSlotAudio(slotId, true);
                loopStationStore.set({
                    ...current,
                    slots: current.slots.map((slot) => (slot.id === slotId ? cleared : slot)),
                });
            }
        },
        audioBufferId ? { restoresBufferIds: [audioBufferId] } : undefined
    );
}
