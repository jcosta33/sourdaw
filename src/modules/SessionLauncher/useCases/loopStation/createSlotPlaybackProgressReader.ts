import { getAudioContext, getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';

import { loopSlotAudio } from './loopSlotAudio';

/** Capture one playback voice and its PCM period without refreshing the cache on each frame. */
export function createSlotPlaybackProgressReader(slotId: string) {
    const owner = loopSlotAudio.get(slotId);
    if (owner?.kind !== 'loop' || !owner.playing) {
        return null;
    }
    const playback = owner.playing;
    const context = getAudioContext();
    const buffer = getCachedAudioBuffer({ bufferId: owner.bufferId });
    if (!buffer || buffer.length === 0 || buffer.sampleRate <= 0 || context.state === 'closed') {
        return () => null;
    }
    const periodUnits = buffer.length * playback.sampleRate;
    let retired = false;

    return () => {
        if (
            retired ||
            loopSlotAudio.get(slotId) !== owner ||
            owner.playing !== playback ||
            getAudioContext() !== context ||
            context.state === 'closed'
        ) {
            retired = true;
            return null;
        }
        const frame = Math.round(context.currentTime * playback.sampleRate);
        const elapsed = Math.max(0, frame - playback.startFrame);
        const elapsedUnits = elapsed * buffer.sampleRate;
        const completedPasses = Math.floor(elapsedUnits / periodUnits);
        return { fraction: (elapsedUnits % periodUnits) / periodUnits, completedPasses };
    };
}
