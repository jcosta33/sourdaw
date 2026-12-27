import { CLIP_LOOP_WINDOW_BEAT_TOLERANCE } from '#/utils/clipLoopOrigin';

import { timelineEditingStore } from '../../stores/timelineEditingStore';
import { getTrackStoreState } from '../getTrackStoreState';

type ClipShift = {
    clipId: string;
    origStartBeat: number;
    origEndBeat: number;
};

export type RippleMovePlan = {
    /** Clips shifted backward to fill the gap left by the moved clip. */
    gapClosedClips: ClipShift[];
    /** Clips shifted forward to make room at the destination. */
    destinationOpenedClips: ClipShift[];
};

type PlanRippleMoveInput = {
    trackId: string;
    clipId: string;
    oldStartBeat: number;
    newStartBeat: number;
    clipDuration: number;
};

type RippleShiftDirection = 'gap-close' | 'destination-open';

function hasValidRippleMoveBounds(oldStartBeat: number, newStartBeat: number, clipDuration: number): boolean {
    if (!Number.isFinite(oldStartBeat) || !Number.isFinite(newStartBeat) || !Number.isFinite(clipDuration)) {
        return false;
    }
    return clipDuration > 0 && oldStartBeat >= 0 && newStartBeat >= 0;
}

function classifyRippleShift(
    clipStartBeat: number,
    oldEndBeat: number,
    newStartBeat: number,
    clipDuration: number
): RippleShiftDirection | null {
    const closesGap = clipStartBeat + CLIP_LOOP_WINDOW_BEAT_TOLERANCE >= oldEndBeat;
    const postCloseStartBeat = closesGap ? clipStartBeat - clipDuration : clipStartBeat;
    const opensDestination = postCloseStartBeat + CLIP_LOOP_WINDOW_BEAT_TOLERANCE >= newStartBeat;

    if (closesGap === opensDestination) {
        return null;
    }
    return closesGap ? 'gap-close' : 'destination-open';
}

/**
 * Computes which clips need to shift when a clip is moved in ripple mode (R-B3.2).
 *
 * Models the move as two sequential steps so total timeline length is conserved:
 * - Gap close: clips starting at or after oldEndBeat shift backward by clipDuration.
 * - Destination open: clips whose post-close start is at or after newStartBeat
 *   shift forward by clipDuration.
 *
 * Clips affected by both steps cancel to a net-zero shift and are omitted from
 * both lists.
 *
 * Returns null when ripple editing is disabled or track is not found.
 */
export function planRippleMove({
    trackId,
    clipId,
    oldStartBeat,
    newStartBeat,
    clipDuration,
}: PlanRippleMoveInput): RippleMovePlan | null {
    const rippleEnabled = timelineEditingStore.value?.rippleEditing ?? false;
    if (!rippleEnabled) {
        return null;
    }

    const state = getTrackStoreState();
    if (!state) {
        return null;
    }

    const track = state.tracks.find((candidateTrack) => candidateTrack.id === trackId);
    if (!track) {
        return null;
    }

    const gapClosedClips: ClipShift[] = [];
    const destinationOpenedClips: ClipShift[] = [];

    if (!hasValidRippleMoveBounds(oldStartBeat, newStartBeat, clipDuration)) {
        return { gapClosedClips, destinationOpenedClips };
    }

    const oldEndBeat = oldStartBeat + clipDuration;

    for (const clip of track.clips) {
        if (clip.id === clipId) {
            continue;
        }
        const direction = classifyRippleShift(clip.startBeat, oldEndBeat, newStartBeat, clipDuration);
        if (!direction) {
            continue;
        }
        const shift: ClipShift = {
            clipId: clip.id,
            origStartBeat: clip.startBeat,
            origEndBeat: clip.endBeat,
        };
        if (direction === 'gap-close') {
            gapClosedClips.push(shift);
        } else {
            destinationOpenedClips.push(shift);
        }
    }

    return { gapClosedClips, destinationOpenedClips };
}
