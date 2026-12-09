import { loopStationStore, type LoopSlot } from '../../stores/loopStationStore';

export function updateLoopSlot(slotId: string, update: (slot: LoopSlot) => LoopSlot): void {
    const state = loopStationStore.value;
    if (state) {
        loopStationStore.set({
            ...state,
            slots: state.slots.map((slot) => (slot.id === slotId ? update(slot) : slot)),
        });
    }
}
