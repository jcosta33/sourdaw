import { audioBufferCache } from '../stores/audioBufferCache';

/** Calls `listener` after each buffer written to the runtime cache; returns the unsubscribe. */
export function subscribeToAudioBufferCache(listener: () => void): () => void {
    return audioBufferCache.subscribe(listener);
}
