import { shiftClipAutomation } from '#/modules/Automation/useCases';
import { shiftLoopOriginEntry } from '#/utils/clipLoopOrigin';
import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { getTrackEligibility } from '../../stores/trackEligibility';
import { moveClip } from '../../useCases/clip/moveClip';
import { relocateAudioSourceTimeFields } from '../../useCases/clip/relocateAudioSourceTimeFields';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { setTrackState } from '../../useCases/setTrackState';

import { expectedClipPlacementsMatch } from './expectedClipPlacementsMatch';

type RestoreClipMovesPayload = Extract<AppAction, { type: 'restoreClipMoves' }>['payload'];
type TrackList = NonNullable<ReturnType<typeof getTrackStoreState>>['tracks'];

function findLiveClip(tracks: TrackList, clipId: string) {
    for (const track of tracks) {
        const clip = track.clips.find((candidate) => candidate.id === clipId);
        if (clip) {
            return clip;
        }
    }
    return undefined;
}

function preflightMovedClips(tracks: TrackList, movedClips: RestoreClipMovesPayload['movedClips']): boolean {
    for (const moved of movedClips) {
        if (!Number.isFinite(moved.startBeat) || moved.startBeat < 0) {
            return false;
        }
        const clip = findLiveClip(tracks, moved.clipId);
        if (!clip || clip.locked) {
            return false;
        }
        const targetTrack = tracks.find((candidate) => candidate.id === moved.trackId);
        if (!targetTrack) {
            return false;
        }
        if (Object.hasOwn(targetTrack, 'kind') && !getTrackEligibility(targetTrack.kind).acceptsClipUpdate) {
            return false;
        }
    }
    return true;
}

function isClipAlreadyAtMovedTarget(moved: RestoreClipMovesPayload['movedClips'][number]): boolean {
    const liveState = getTrackStoreState();
    if (!liveState) {
        return false;
    }
    const targetTrack = liveState.tracks.find((candidate) => candidate.id === moved.trackId);
    const liveClip = targetTrack?.clips.find((candidate) => candidate.id === moved.clipId);
    return liveClip !== undefined && Object.is(liveClip.startBeat, moved.startBeat);
}

function preflightNeighborShifts(payload: RestoreClipMovesPayload, tracks: TrackList): boolean {
    const movedClipIds = new Set(payload.movedClips.map((moved) => moved.clipId));
    for (const shifted of payload.neighborShifts) {
        if (movedClipIds.has(shifted.clipId)) {
            continue;
        }
        const clip = findLiveClip(tracks, shifted.clipId);
        if (!clip || clip.locked) {
            return false;
        }
    }
    return true;
}

function preflightRestoreClipMoves(payload: RestoreClipMovesPayload): boolean {
    if (
        payload.expectedPlacements !== undefined &&
        !expectedClipPlacementsMatch(payload.expectedPlacements, { requireUnlocked: true })
    ) {
        return false;
    }
    const liveState = getTrackStoreState();
    if (!liveState) {
        return true;
    }
    return (
        preflightMovedClips(liveState.tracks, payload.movedClips) && preflightNeighborShifts(payload, liveState.tracks)
    );
}

/**
 * Guarded inverse of `moveClips`: restores every moved clip to its pre-gesture
 * placement, then restores the neighbors any ripple plan shifted back to their
 * recorded original positions across all tracks. Emitted only by the
 * `moveClips` handler — never invoked directly.
 */
export const handleRestoreClipMoves = createHandler<'restoreClipMoves'>({
    canReportConflict: true,
    execute: (action) => {
        if (!preflightRestoreClipMoves(action.payload)) {
            return { status: 'conflict' };
        }
        for (const moved of action.payload.movedClips) {
            if (isClipAlreadyAtMovedTarget(moved)) {
                continue;
            }
            // `historicalPlacement`: each `moved` names the clip's pre-gesture
            // host — a placement the document itself held, which the placement
            // rule may not have allowed. A replay that refuses it would strand
            // that clip on the wrong track while the restore reports written.
            const movedOk = moveClip(moved.clipId, moved.trackId, moved.startBeat, undefined, true, {
                historicalPlacement: true,
            });
            if (movedOk === false) {
                return { status: 'conflict' };
            }
        }
        const shifts = action.payload.neighborShifts;
        if (shifts.length === 0) {
            return { status: 'written' };
        }
        const movedClipIds = new Set(action.payload.movedClips.map((moved) => moved.clipId));
        const shiftMap = new Map(
            shifts.filter((shifted) => !movedClipIds.has(shifted.clipId)).map((shifted) => [shifted.clipId, shifted])
        );
        if (shiftMap.size === 0) {
            return { status: 'written' };
        }
        const state = getTrackStoreState();
        if (!state) {
            return { status: 'written' };
        }
        const collateralDeltas = new Map<string, number>();
        setTrackState({
            ...state,
            tracks: state.tracks.map((track) => ({
                ...track,
                clips: track.clips.map((clip) => {
                    const origin = shiftMap.get(clip.id);
                    if (!origin) {
                        return clip;
                    }
                    const delta = origin.origStartBeat - clip.startBeat;
                    if (delta === 0 && origin.origEndBeat === clip.endBeat) {
                        return clip;
                    }
                    if (delta !== 0) {
                        collateralDeltas.set(clip.id, delta);
                    }
                    return {
                        ...clip,
                        startBeat: origin.origStartBeat,
                        endBeat: origin.origEndBeat,
                        // The recorded neighbors were relocated by the forward
                        // gesture's ripple; the undo reverses that relocation,
                        // so the loop anchor rides the same delta back (#4988).
                        ...shiftLoopOriginEntry(clip, delta),
                        ...relocateAudioSourceTimeFields(clip, delta),
                    };
                }),
            })),
        });
        for (const [collateralClipId, delta] of collateralDeltas) {
            shiftClipAutomation(collateralClipId, delta);
        }
        return { status: 'written' };
    },
    describe: () => ({ label: 'Restore clip moves' }),
    undoable: false,
});
