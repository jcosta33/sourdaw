import { logger } from '#/infra/logger/appLogger';
import { getAllTracks, projectTrackToLiveStrip } from '#/modules/Arrangement/useCases';
import {
    getCachedAudioBuffer,
    getTrackStrip,
    openCachedAudioBufferHold,
    playLoopStationBuffer,
} from '#/modules/AudioEngine/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { loopStationStore } from '../../stores/loopStationStore';

import { loopSlotAudio } from './loopSlotAudio';
import { stopLoopSlotAudio } from './stopLoopSlotAudio';
import { stopSlot } from './stopSlot';

/** Start the resident loop on its track. A repeated Play leaves the current pass running. */
export function triggerSlot(slotId: string): void {
    const state = loopStationStore.value;
    const slot = state?.slots.find((s) => s.id === slotId);
    if (!state || !slot || slot.layers.length === 0) {
        return;
    }
    const bufferId = slot.audioBufferId;
    const buffer = bufferId ? getCachedAudioBuffer({ bufferId }) : null;
    if (!buffer || !bufferId) {
        notifyUser('This loop’s recorded audio is unavailable.', 'error');
        stopSlot(slotId);
        return;
    }

    const owner = loopSlotAudio.get(slotId);
    if (owner?.kind === 'capture' || (owner?.kind === 'loop' && owner.playing && owner.bufferId === bufferId)) {
        return;
    }
    if (owner && owner.bufferId !== bufferId) {
        stopLoopSlotAudio(slotId, true);
    }
    try {
        const tracks = getAllTracks().filter((track) => track.id === slot.trackId);
        if (tracks.length !== 1 || tracks[0]?.kind !== 'audio') {
            throw new Error('The project no longer has an audio track for this loop.');
        }
        // Stopped projects may never have projected this track's live strip.
        // Arrangement validates its current owner and restores its saved routing.
        if (!getTrackStrip(slot.trackId)) {
            const result = projectTrackToLiveStrip({ trackId: slot.trackId });
            if (result?.acceptance !== 'accepted' || result.application !== 'applied') {
                throw new Error('Loop Station could not initialize the track’s playback route.');
            }
        }
        const retained = owner?.bufferId === bufferId ? owner : null;
        const cacheHold = retained ? retained.cacheHold : openCachedAudioBufferHold();
        cacheHold.retain(bufferId);
        let playback: ReturnType<typeof playLoopStationBuffer>;
        try {
            playback = playLoopStationBuffer({ trackId: slot.trackId, buffer, volume: slot.volume });
        } catch (error) {
            if (!retained) {
                cacheHold.release();
            }
            throw error;
        }
        const playing = { kind: 'loop' as const, bufferId, cacheHold, playing: playback };
        loopSlotAudio.set(slotId, playing);
        loopStationStore.set({
            ...state,
            slots: state.slots.map((s) => (s === slot ? { ...s, state: 'playing' } : s)),
        });
        void playback.ready.catch((error: unknown) => {
            if (loopSlotAudio.get(slotId) === playing && playing.playing === playback) {
                failPlayback(slotId, error);
            }
        });
    } catch (error) {
        failPlayback(slotId, error);
    }
}

function failPlayback(slotId: string, error: unknown): void {
    stopSlot(slotId);
    logger.error(new Error('Loop Station playback failed', { cause: error }));
    notifyUser('The loop could not play through its track. Check the audio output and try again.', 'error');
}
