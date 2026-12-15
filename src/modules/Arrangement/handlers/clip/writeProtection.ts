import { getTrackStoreState } from '../../useCases/getTrackStoreState';

import { describeProtectedClipLocation, describeProtectedTrack } from './describeProtectedTarget';
import { findTimeOperationProtectionRefusal } from './findTimeOperationRefusal';

/** The clips and tracks an action writes, read from its payload; a target the project does not hold is not judged. */
export type WriteTargets = {
    readonly clipIds?: readonly string[];
    readonly trackIds?: readonly string[];
    /** A global time edit that moves every clip ending after this beat. */
    readonly movesClipsEndingAfterBeat?: number;
};

function findClipProtectionRefusal(clipId: string): string | null {
    const tracks = getTrackStoreState()?.tracks ?? [];
    const owner = tracks.find((track) => track.clips.some((clip) => clip.id === clipId));
    const clip = owner?.clips.find((candidate) => candidate.id === clipId);
    if (!owner || !clip) {
        return null;
    }
    if (clip.locked) {
        return `${describeProtectedClipLocation(clip, owner, tracks)} is locked`;
    }
    return owner.frozen === true ? `${describeProtectedTrack(owner, tracks)} is frozen` : null;
}

function findTrackProtectionRefusal(trackId: string): string | null {
    const tracks = getTrackStoreState()?.tracks ?? [];
    const track = tracks.find((candidate) => candidate.id === trackId);
    return track?.frozen === true ? `${describeProtectedTrack(track, tracks)} is frozen` : null;
}

/**
 * Why a write to these targets is refused by their protection (a locked clip, a frozen track), or null.
 * The one law a handler's forward-dispatch admission reads, and its batch `validate` too wherever it reads
 * live store state. `handleAddClip` is the exception: its `validate` plans against the batch's own track state
 * (a track an earlier step creates or freezes), so it keeps its own planned frozen check.
 */
export function findWriteProtectionRefusal({
    clipIds = [],
    trackIds = [],
    movesClipsEndingAfterBeat,
}: WriteTargets): string | null {
    for (const clipId of clipIds) {
        const refusal = findClipProtectionRefusal(clipId);
        if (refusal !== null) {
            return refusal;
        }
    }
    for (const trackId of trackIds) {
        const refusal = findTrackProtectionRefusal(trackId);
        if (refusal !== null) {
            return refusal;
        }
    }
    if (movesClipsEndingAfterBeat === undefined) {
        return null;
    }
    return findTimeOperationProtectionRefusal({ fromBeat: movesClipsEndingAfterBeat });
}

/** A handler's forward-dispatch admission: the protection refusal of the targets it declares for an action. */
export function admitWriteTargets<Action>(
    declareTargets: (action: Action) => WriteTargets
): (action: Action) => string | null {
    return (action) => findWriteProtectionRefusal(declareTargets(action));
}
