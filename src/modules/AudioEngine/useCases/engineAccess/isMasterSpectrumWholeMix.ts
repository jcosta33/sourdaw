import { isNativeCarryingTracks } from '../livePlayback/isNativeCarryingTracks';

import { canServeNativeMasterDisplayAnalysers } from './nativeMasterDisplayFeed';

/** Whether the analyser `getMasterSpectrumAnalyser` returns now hears every sounding track. */
export function isMasterSpectrumWholeMix(): boolean {
    return !isNativeCarryingTracks() || canServeNativeMasterDisplayAnalysers();
}
