import { pushUndoEntry } from '#/modules/Command/useCases';

import { getNextSlotId } from '../../repositories/loopStationIdCounter/getNextSlotId';
import { loopStationStore, type LoopSlot } from '../../stores/loopStationStore';

import { stopLoopSlotAudio } from './stopLoopSlotAudio';

export function createSlot(trackId: string, row: number, column: number): void {
    const state = loopStationStore.value;
    if (!state) {
        return;
    }

    const slot: LoopSlot = {
        id: getNextSlotId(),
        trackId,
        row,
        column,
        state: 'empty',
        lengthBeats: 0,
        layers: [],
        loopCount: 0,
        volume: 1,
        quantize: true,
        fadeBeats: 0.125,
    };

    loopStationStore.set({ ...state, slots: [...state.slots, slot] });

    pushUndoEntry(
        'Create loop slot',
        () => {
            const current = loopStationStore.value;
            if (!current) {
                return;
            }
            stopLoopSlotAudio(slot.id, true);
            loopStationStore.set({ ...current, slots: current.slots.filter((candidate) => candidate.id !== slot.id) });
        },
        () => {
            const current = loopStationStore.value;
            if (!current) {
                return;
            }
            loopStationStore.set({ ...current, slots: [...current.slots, slot] });
        }
    );
}
