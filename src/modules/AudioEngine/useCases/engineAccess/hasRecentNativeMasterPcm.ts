import { nativeMasterDisplayFeed as state } from './nativeMasterDisplayFeedState';

const PCM_RECENT_MS = 250;

/**
 * Whether native PCM was lately written towards the composite. Until it is, after a start or a flush,
 * the composite's analysers hear nothing of the native output.
 */
export function hasRecentNativeMasterPcm(): boolean {
    return state.lastPcmWriteAt !== null && performance.now() - state.lastPcmWriteAt <= PCM_RECENT_MS;
}
