import { batchStoreUpdates } from '#/infra/store/createStore';

import { loopStationStore } from '../../stores/loopStationStore';

import { stopSlot } from './stopSlot';
import { triggerSlot } from './triggerSlot';

export function triggerScene(column: number): void {
    const state = loopStationStore.value;
    if (!state) {
        return;
    }
    batchStoreUpdates(() => {
        loopStationStore.set({ ...state, activeScene: column });
        for (const slot of state.slots) {
            if (slot.column === column && slot.layers.length > 0) {
                triggerSlot(slot.id);
            } else if (slot.column !== column && (slot.state === 'playing' || slot.state === 'overdubbing')) {
                stopSlot(slot.id);
            }
        }
    });
}
