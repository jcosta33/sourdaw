import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { getTrackEligibility } from '../../stores/trackEligibility';
import { removeClip } from '../../useCases/clip/removeClip';
import { captureRetiredTakeLanes } from '../../useCases/comping/captureRetiredTakeLanes';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { undoRippleInsertClip } from '../../useCases/rippleInsert/undoRippleInsertClip';

import { expectedClipPlacementsMatch } from './expectedClipPlacementsMatch';

type DiscardDrawnClipPayload = Extract<AppAction, { type: 'discardDrawnClip' }>['payload'];

type LiveTracks = NonNullable<ReturnType<typeof getTrackStoreState>>['tracks'];

function trackAcceptsClipUpdate(track: LiveTracks[number]): boolean {
    return !Object.hasOwn(track, 'kind') || getTrackEligibility(track.kind).acceptsClipUpdate;
}

function findDrawnClipOwner(tracks: LiveTracks, clipId: string) {
    for (const track of tracks) {
        const clip = track.clips.find((candidate) => candidate.id === clipId);
        if (clip) {
            return { track, clip };
        }
    }
    return undefined;
}

function preflightShiftedNeighbors(tracks: LiveTracks, payload: DiscardDrawnClipPayload): boolean {
    const shiftedClips = payload.ripplePlan?.shiftedClips ?? [];
    if (shiftedClips.length === 0) {
        return true;
    }
    const hostTrack = tracks.find((candidate) => candidate.id === payload.trackId);
    if (!hostTrack || !trackAcceptsClipUpdate(hostTrack)) {
        return false;
    }
    return shiftedClips.every((shifted) => {
        const shiftedClip = hostTrack.clips.find((candidate) => candidate.id === shifted.clipId);
        return shiftedClip !== undefined && !shiftedClip.locked;
    });
}

function preflightUnguardedDiscardDrawnClip(payload: DiscardDrawnClipPayload): boolean {
    const liveState = getTrackStoreState();
    if (!liveState) {
        return true;
    }
    const owner = findDrawnClipOwner(liveState.tracks, payload.clipId);
    if (!owner || owner.clip.locked || !trackAcceptsClipUpdate(owner.track)) {
        return false;
    }
    return preflightShiftedNeighbors(liveState.tracks, payload);
}

/**
 * Guarded inverse of `drawClip`: removes the drawn clip and restores any
 * neighbors the ripple insert shifted forward. Emitted only by the `drawClip`
 * handler's `describe()` — never invoked directly.
 */
export const handleDiscardDrawnClip = createHandler<'discardDrawnClip'>({
    canReportConflict: true,
    execute: (action) => {
        if (action.payload.expectedPlacements !== undefined) {
            if (!expectedClipPlacementsMatch(action.payload.expectedPlacements, { requireUnlocked: true })) {
                return { status: 'conflict' };
            }
        } else if (!preflightUnguardedDiscardDrawnClip(action.payload)) {
            return { status: 'conflict' };
        }
        const retiredTakeLanes = action.payload.retiredTakeLanes;
        if (retiredTakeLanes) {
            // Capture what removing the drawn clip is about to retire, in place, so
            // the paired redo — which re-adds the same clip id — can put back a take
            // that landed on it after the draw.
            retiredTakeLanes.splice(0, retiredTakeLanes.length, ...captureRetiredTakeLanes([action.payload.clipId]));
        }
        removeClip(action.payload.clipId);
        const plan = action.payload.ripplePlan;
        if (plan && plan.shiftedClips.length > 0) {
            // Fresh shift objects: the snapshot is readonly, the use case's plan is not.
            undoRippleInsertClip({
                trackId: action.payload.trackId,
                plan: { shiftedClips: plan.shiftedClips.map((shift) => ({ ...shift })) },
            });
        }
        return { status: 'written' };
    },
    describe: () => ({ label: 'Discard drawn clip' }),
    undoable: false,
});
