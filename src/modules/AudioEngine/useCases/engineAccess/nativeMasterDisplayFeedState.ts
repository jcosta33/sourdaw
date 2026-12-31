import { type MasterDisplayAnalysers } from '../../repositories/webAudioEngine/createMasterDisplayAnalysers';
import { nativeEnginePlayheadFeed } from '../livePlayback/nativeEnginePlayheadFeedState';
import { nativeLiveGraphSession } from '../livePlayback/nativeLiveGraphSessionState';

type MasterFeedState = {
    composite: MasterDisplayAnalysers | null;
    failedCompositeContext: BaseAudioContext | null;
    running: boolean;
    epoch: number;
    readInFlight: boolean;
    resetInFlight: boolean;
    pendingRustReset: boolean;
    observedFeedEpoch: number;
    observedRearmEpoch: number;
    lastConsumerAt: number;
    lastPcmWriteAt: number | null;
    lastResetWarnAt: number | null;
    leftBuffer: Float32Array | null;
    rightBuffer: Float32Array | null;
};

export const nativeMasterDisplayFeed: MasterFeedState = {
    composite: null,
    failedCompositeContext: null,
    running: false,
    epoch: 0,
    readInFlight: false,
    resetInFlight: false,
    pendingRustReset: false,
    observedFeedEpoch: -1,
    observedRearmEpoch: -1,
    lastConsumerAt: 0,
    lastPcmWriteAt: null,
    lastResetWarnAt: null,
    leftBuffer: null,
    rightBuffer: null,
};

/** Whether the native engine is the audible carrier and its playhead feed is running. */
export function isNativeMasterFeedActive(): boolean {
    return nativeLiveGraphSession.audibleCarrier && nativeEnginePlayheadFeed.running;
}
