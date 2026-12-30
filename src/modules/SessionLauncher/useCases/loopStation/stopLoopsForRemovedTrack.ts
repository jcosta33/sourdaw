import { getAllTracks } from '#/modules/Arrangement/useCases';

import { committedLoopStationStore } from '../../stores/committedLoopStationStore';
import { loopStationStore } from '../../stores/loopStationStore';

import { clearLoopSlotContent } from './clearLoopSlotContent';
import { stopLoopSlotAudio } from './stopLoopSlotAudio';

/** Retire live audio; keep empty pads and committed pads shared by another arrangement for replay. */
export function stopLoopsForRemovedTrack({ trackId }: { trackId: string }): void {
    const state = loopStationStore.value;
    if (!state || getAllTracks().some((track) => track.id === trackId)) {
        return;
    }
    if (!state.slots.some((slot) => slot.trackId === trackId)) {
        return;
    }
    const committed = committedLoopStationStore.value?.slots ?? [];
    const slots = state.slots.flatMap((slot) => {
        if (slot.trackId !== trackId) {
            return [slot];
        }
        stopLoopSlotAudio(slot.id, true);
        const retained = committed.find((candidate) => candidate.id === slot.id && candidate.trackId === trackId);
        if (retained) {
            return [{ ...retained, state: 'stopped' as const, loopCount: 0 }];
        }
        if (slot.audioBufferId || slot.layers.length > 0) {
            return [];
        }
        return [slot.state === 'empty' ? slot : clearLoopSlotContent(slot)];
    });
    loopStationStore.set({ ...state, slots });
}
