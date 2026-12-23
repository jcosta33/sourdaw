import { type EngineLoopRegion } from '../../models/EngineTransportPosition';

import { secondsToFrames } from './secondsToFrames';

/** `MIN_LOOP_FRAMES` in `crates/daw-engine/src/transport_map.rs`. */
export const MIN_NATIVE_LOOP_FRAMES = 512;

/** Matches `LoopRegion::active_end().is_some()` in `crates/daw-engine/src/transport_map.rs`. */
export function isEffectiveEngineLoop(region: EngineLoopRegion | null, sampleRate: number): boolean {
    if (
        !region ||
        !region.enabled ||
        !Number.isFinite(sampleRate) ||
        sampleRate <= 0 ||
        !Number.isFinite(region.startSeconds) ||
        !Number.isFinite(region.endSeconds) ||
        region.startSeconds < 0 ||
        region.endSeconds < 0
    ) {
        return false;
    }
    const startFrame = secondsToFrames(region.startSeconds, sampleRate);
    const endFrame = secondsToFrames(region.endSeconds, sampleRate);
    if (!Number.isSafeInteger(startFrame) || !Number.isSafeInteger(endFrame)) {
        return false;
    }
    return endFrame >= startFrame + MIN_NATIVE_LOOP_FRAMES;
}
