import { batchStoreUpdates } from '#/infra/store/createStore';

import { loopStationStore } from '../../stores/loopStationStore';

import { stopSlot } from './stopSlot';

/** Retire capture and playback when the committed track removal hides their controls. */
export function stopLoopsForRemovedTrack({ trackId }: { trackId: string }): void {
    const slots = loopStationStore.value?.slots ?? [];
    batchStoreUpdates(() => {
        for (const slot of slots) {
            if (slot.trackId === trackId) {
                stopSlot(slot.id, true);
            }
        }
    });
}
