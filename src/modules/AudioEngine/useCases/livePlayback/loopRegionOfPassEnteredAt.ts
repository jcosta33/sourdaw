import { type EngineLoopRegion } from '../../models/EngineTransportPosition';

import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { secondsToFrames } from './secondsToFrames';

/**
 * The session's region while its loop is enabled, as the transport handed it, in
 * the exact seconds a loop beat integrates to. Every consumer turns an edge into
 * a frame (`secondsToFrames`) before it compares, so the region is not snapped
 * to whole frames here.
 */
function engineLoopRegion(): EngineLoopRegion | null {
    const { loopRegion, loopEnabled } = nativeLiveGraphSession;
    if (!loopEnabled || !loopRegion) {
        return null;
    }
    return loopRegion;
}

/**
 * The region a pass entered at `positionSeconds` wraps over, or `null` when it
 * plays straight through: the session's loop is enabled, holds a region, and the
 * entry frame lies before the region's end frame. The one rule both the pass
 * span and the entry chase of the edge that arms it decide by.
 */
export function loopRegionOfPassEnteredAt(positionSeconds: number, sampleRate: number): EngineLoopRegion | null {
    const region = engineLoopRegion();
    if (!region || secondsToFrames(positionSeconds, sampleRate) >= secondsToFrames(region.endSeconds, sampleRate)) {
        return null;
    }
    return region;
}
