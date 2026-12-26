import { getHeldClips } from '../../models/TrackAlternativeClips';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';

import {
    describeProtectedClip,
    describeProtectedClipLocation,
    describeProtectedTrack,
} from './describeProtectedTarget';

type TimeOperationWindow = {
    /** The first beat the operation reads or moves; every clip ending after it is touched. */
    fromBeat: number;
};

/**
 * Why an agent-admitted global time edit must not run, or null when it may. The operation moves
 * or cuts every clip that ends after `fromBeat`, so a locked clip, or a clip whose track is
 * frozen, would be moved against its own protection: a lock exists so a clip stays where it is,
 * and a freeze renders the track's audio against its current placement.
 */
export function findTimeOperationProtectionRefusal({ fromBeat }: TimeOperationWindow): string | null {
    const tracks = getTrackStoreState()?.tracks ?? [];
    for (const track of tracks) {
        for (const clip of getHeldClips(track)) {
            if (!(clip.endBeat > fromBeat)) {
                continue;
            }
            if (track.frozen) {
                return `${describeProtectedTrack(track, tracks)} is frozen and holds ${describeProtectedClip(clip, track, tracks)}, which this edit would move; unfreeze the track first`;
            }
            if (clip.locked) {
                return `${describeProtectedClipLocation(clip, track, tracks)} is locked and this edit would move it; unlock the clip first`;
            }
        }
    }
    return null;
}

/** Why a beat range is no range a time edit can act on, or null when it is one. */
export function findBeatRangeRefusal(startBeat: number, endBeat: number): string | null {
    if (!Number.isFinite(startBeat) || !Number.isFinite(endBeat)) {
        return 'The time range must be finite beats';
    }
    if (startBeat < 0) {
        return `The time range cannot start before beat 0 (got ${String(startBeat)})`;
    }
    if (endBeat <= startBeat) {
        return `The time range is empty or inverted: it ends at beat ${String(endBeat)}, which is not after its start at beat ${String(startBeat)}`;
    }
    return null;
}

/** Why an insertion position and length name no gap, or null when they do. */
export function findInsertionRefusal(atBeat: number, durationBeats: number): string | null {
    if (!Number.isFinite(atBeat) || !Number.isFinite(durationBeats)) {
        return 'The inserted time must be finite beats';
    }
    if (atBeat < 0) {
        return `Time cannot be inserted before beat 0 (got ${String(atBeat)})`;
    }
    if (durationBeats <= 0) {
        return `The inserted time must be longer than zero beats (got ${String(durationBeats)})`;
    }
    return null;
}
