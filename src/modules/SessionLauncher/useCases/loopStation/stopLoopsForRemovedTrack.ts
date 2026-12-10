import { getAllTracks } from '#/modules/Arrangement/useCases';

import { loopStationStore } from '../../stores/loopStationStore';

import { clearLoopSlotContent } from './clearLoopSlotContent';
import { stopLoopSlotAudio } from './stopLoopSlotAudio';

/** Retire owned audio. An empty pad remains available if Undo restores the track in this root. */
export function stopLoopsForRemovedTrack({ trackId }: { trackId: string }): void {
    const state = loopStationStore.value;
    if (!state || getAllTracks().some((track) => track.id === trackId)) {
        return;
    }
    if (!state.slots.some((slot) => slot.trackId === trackId)) {
        return;
    }
    const slots = state.slots.flatMap((slot) => {
        if (slot.trackId !== trackId) {
            return [slot];
        }
        stopLoopSlotAudio(slot.id, true);
        if (slot.audioBufferId || slot.layers.length > 0) {
            return [];
        }
        return [slot.state === 'empty' ? slot : clearLoopSlotContent(slot)];
    });
    loopStationStore.set({ ...state, slots });
}
