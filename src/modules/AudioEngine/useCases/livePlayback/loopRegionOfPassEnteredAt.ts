import { type EngineLoopRegion } from '../../models/EngineTransportPosition';

import { loopFrameSeconds } from './loopFrameSeconds';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { secondsToFrames } from './secondsToFrames';

/**
 * The region the engine wraps, on its own whole frames (`loopFrameSeconds`).
 *
 * The session holds the region as the transport handed it, in exact seconds a
 * loop beat integrates to, while every stored message and the engine itself sit
 * on whole frames. Converted here, once, so every comparison downstream (the
 * pass span, the admission span, the loop-start chase and its place among that
 * frame's stored messages) is a frame comparison.
 */
function engineLoopRegion(sampleRate: number): EngineLoopRegion | null {
    const { loopRegion, loopEnabled } = nativeLiveGraphSession;
    if (!loopEnabled || !loopRegion) {
        return null;
    }
    return { ...loopRegion, ...loopFrameSeconds(loopRegion, sampleRate) };
}

/**
 * The region a pass entered at `positionSeconds` wraps over, or `null` when it
 * plays straight through: the session's loop is enabled, holds a region, and the
 * entry frame lies before the region's end frame. The one rule both the pass
 * span and the entry chase of the edge that arms it decide by.
 */
export function loopRegionOfPassEnteredAt(positionSeconds: number, sampleRate: number): EngineLoopRegion | null {
    const region = engineLoopRegion(sampleRate);
    if (!region || secondsToFrames(positionSeconds, sampleRate) >= secondsToFrames(region.endSeconds, sampleRate)) {
        return null;
    }
    return region;
}
