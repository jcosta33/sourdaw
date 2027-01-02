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

import { loopSlotAudio, type LoopSlotPlayback } from './loopSlotAudio';
import { stopLoopSlotAudio } from './stopLoopSlotAudio';
import { stopSlot } from './stopSlot';

import type { LoopSlot } from '../../stores/loopStationStore';

type ResidentPcm = { bufferId: string; buffer: AudioBuffer };

/** Start the resident loop on its track. A repeated Play leaves the current pass running. */
export function triggerSlot(slotId: string, options?: { anchorFrame?: number }): void {
    const state = loopStationStore.value;
    const slot = state?.slots.find((s) => s.id === slotId);
    if (!state || !slot || slot.layers.length === 0) {
        return;
    }
    const pcm = findResidentPcm(slot);
    if (!pcm) {
        notifyUser('This loop’s recorded audio is unavailable.', 'error');
        stopSlot(slotId);
        return;
    }

    try {
        const playing = scheduleResidentLoop(slot, pcm, options?.anchorFrame);
        if (!playing) {
            return;
        }
        const playback = playing.playing;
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

function findResidentPcm(slot: LoopSlot): ResidentPcm | null {
    const bufferId = slot.audioBufferId;
    if (!bufferId) {
        return null;
    }
    const buffer = getCachedAudioBuffer({ bufferId });
    return buffer ? { bufferId, buffer } : null;
}

function scheduleResidentLoop(slot: LoopSlot, pcm: ResidentPcm, anchorFrame?: number) {
    const owner = loopSlotAudio.get(slot.id);
    if (owner?.kind === 'capture') {
        return null;
    }
    if (owner?.bufferId === pcm.bufferId) {
        return owner.playing ? null : startPlaybackWithHold(slot, pcm, owner, anchorFrame);
    }
    if (owner) {
        stopLoopSlotAudio(slot.id, true);
    }
    return startPlaybackWithHold(slot, pcm, undefined, anchorFrame);
}

function startPlaybackWithHold(
    slot: LoopSlot,
    { bufferId, buffer }: ResidentPcm,
    retainedOwner?: LoopSlotPlayback,
    anchorFrame?: number
) {
    requireLoopOutputRoute(slot.trackId);
    const cacheHold = retainedOwner?.cacheHold ?? openCachedAudioBufferHold();
    cacheHold.retain(bufferId);
    try {
        const playInput: Parameters<typeof playLoopStationBuffer>[0] = {
            trackId: slot.trackId,
            buffer,
            volume: slot.volume,
        };
        if (anchorFrame !== undefined) {
            playInput.anchorFrame = anchorFrame;
        }
        const playing = playLoopStationBuffer(playInput);
        return { ...retainedOwner, kind: 'loop' as const, bufferId, cacheHold, playing };
    } catch (error) {
        if (!retainedOwner) {
            cacheHold.release();
        }
        throw error;
    }
}

function requireLoopOutputRoute(trackId: string): void {
    const tracks = getAllTracks().filter((track) => track.id === trackId);
    if (tracks.length !== 1 || tracks[0]?.kind !== 'audio') {
        throw new Error('The project no longer has an audio track for this loop.');
    }
    // Stopped projects may never have projected this track's live strip.
    // Arrangement validates its current owner and restores its saved routing.
    if (!getTrackStrip(trackId)) {
        const result = projectTrackToLiveStrip({ trackId });
        if (result?.acceptance !== 'accepted' || result.application !== 'applied') {
            throw new Error('Loop Station could not initialize the track’s playback route.');
        }
    }
}

function failPlayback(slotId: string, error: unknown): void {
    stopSlot(slotId);
    logger.error(new Error('Loop Station playback failed', { cause: error }));
    notifyUser('The loop could not play through its track. Check the audio output and try again.', 'error');
}
