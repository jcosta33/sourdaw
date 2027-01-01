import { useSyncExternalStore } from 'react';

import { peekCachedAudioBufferWaveformPeaks, subscribeToAudioBufferCache } from '#/modules/AudioEngine/useCases';

import { buildLoopSoundPath, LOOP_SOUND_LINES } from '../helpers/loopSoundPath';

// The engine hands back the same peaks until the audio changes, so each recording's path is built once.
const pathsByPeaks = new WeakMap<Float32Array, string>();

function readLoopSoundPath(bufferId: string | undefined): string | null {
    if (bufferId === undefined) {
        return null;
    }
    const peaks = peekCachedAudioBufferWaveformPeaks({ bufferId, numBins: LOOP_SOUND_LINES });
    if (peaks === null) {
        return null;
    }
    const known = pathsByPeaks.get(peaks);
    if (known !== undefined) {
        return known;
    }
    const path = buildLoopSoundPath(peaks);
    pathsByPeaks.set(peaks, path);
    return path;
}

/** The drawn sound of a loop's audio, or null until that audio is loaded. */
export function useLoopSoundPath(bufferId: string | undefined): string | null {
    return useSyncExternalStore(subscribeToAudioBufferCache, () => readLoopSoundPath(bufferId));
}
