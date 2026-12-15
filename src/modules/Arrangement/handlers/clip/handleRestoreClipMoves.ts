import { shiftClipAutomation } from '#/modules/Automation/useCases';
import { shiftLoopOriginEntry } from '#/utils/clipLoopOrigin';
import { createHandler } from '#/utils/createHandler';

import { moveClip } from '../../useCases/clip/moveClip';
import { relocateAudioSourceTimeFields } from '../../useCases/clip/relocateAudioSourceTimeFields';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { setTrackState } from '../../useCases/setTrackState';

import { expectedClipPlacementsMatch } from './expectedClipPlacementsMatch';

/**
 * Guarded inverse of `moveClips`: restores every moved clip to its pre-gesture
 * placement, then restores the neighbors any ripple plan shifted back to their
 * recorded original positions across all tracks. Emitted only by the
 * `moveClips` handler — never invoked directly.
 */
export const handleRestoreClipMoves = createHandler<'restoreClipMoves'>({
    canReportConflict: true,
    execute: (action) => {
        if (
            action.payload.expectedPlacements !== undefined &&
            !expectedClipPlacementsMatch(action.payload.expectedPlacements)
        ) {
            return { status: 'conflict' };
        }
        for (const moved of action.payload.movedClips) {
            // `historicalPlacement`: each `moved` names the clip's pre-gesture
            // host — a placement the document itself held, which the placement
            // rule may not have allowed. A replay that refuses it would strand
            // that clip on the wrong track while the restore reports written.
            moveClip(moved.clipId, moved.trackId, moved.startBeat, undefined, true, { historicalPlacement: true });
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
