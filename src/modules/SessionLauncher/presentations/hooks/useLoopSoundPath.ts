import { useSyncExternalStore } from 'react';

import {
    getCachedAudioBuffer,
    getCachedAudioBufferWaveformPeaks,
    subscribeCachedAudioBuffer,
} from '#/modules/AudioEngine/useCases';

import { buildLoopSoundPath, LOOP_SOUND_LINES } from '../helpers/loopSoundPath';

// The engine hands back the same peaks until the audio changes, so each recording's path is built once.
const pathsByPeaks = new WeakMap<Float32Array, string>();

const unsubscribeNothing = (): void => undefined;

function readLoopSoundPath(bufferId: string | undefined): string | null {
    // Peaks of audio that is not loaded read as silence, which would draw a ring that is not there.
    if (bufferId === undefined || getCachedAudioBuffer({ bufferId }) === null) {
        return null;
    }
    const peaks = getCachedAudioBufferWaveformPeaks({ bufferId, numBins: LOOP_SOUND_LINES });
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
    return useSyncExternalStore(
        (onChange) => {
            if (bufferId === undefined) {
                return unsubscribeNothing;
            }
            return subscribeCachedAudioBuffer({ bufferId, onCached: onChange });
        },
        () => readLoopSoundPath(bufferId)
    );
}
