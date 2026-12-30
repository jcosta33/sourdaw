import { isNativeCarryingTracks } from '../livePlayback/isNativeCarryingTracks';

import { isNativeMasterFeedActive, nativeMasterDisplayFeed } from './nativeMasterDisplayFeedState';
import { readAudioEngine } from './readAudioEngine';

/**
 * Whether the analyser `getMasterSpectrumAnalyser` returns now hears every
 * sounding track. Creates no composite and starts no pump. A composite nobody
 * has asked for yet counts: a caller that waited for it to exist would never
 * make that first request.
 */
export function isMasterSpectrumWholeMix(): boolean {
    if (!isNativeCarryingTracks()) {
        return true;
    }
    if (!isNativeMasterFeedActive()) {
        return false;
    }

    const { failedCompositeContext } = nativeMasterDisplayFeed;
    return failedCompositeContext === null || failedCompositeContext !== readAudioEngine().context;
}
