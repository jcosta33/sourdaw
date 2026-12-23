import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { type ClipRippleInsertPlanSnapshot } from '../../events/arrangementClipAppActions';
import { type RetiredTakeLaneSnapshot } from '../../events/arrangementClipStateSnapshots';
import { getTrackEligibility } from '../../stores/trackEligibility';
import { addClip } from '../../useCases/clip/addClip';
import { restoreTakesForClip } from '../../useCases/comping/restoreTakesForClip';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { rippleInsertClip } from '../../useCases/rippleInsert/rippleInsertClip';

import { pairedInverseForRedo } from './takeRetirementRedo';

type RestoreDrawnClipAction = Extract<AppAction, { type: 'restoreDrawnClip' }>;

/**
 * The capture the paired discard recorded when it ran at undo time.
 *
 * Read from the inverse on the live future stack rather than this action's own
 * payload: the session mirror serializes the entry at commit time and parses the
 * inverse and the redo into independent objects, so a shared array on the two
 * payloads is empty whenever the entry crossed a reload. A redo invoked outside
 * the live stack — a direct call with no paired entry — has only its own payload
 * to fall back on.
 */
function pendingRetiredTakeLanes(action: RestoreDrawnClipAction): readonly RetiredTakeLaneSnapshot[] {
    const inverse = pairedInverseForRedo(action);
    if (inverse === undefined) {
        return action.payload.retiredTakeLanes ?? [];
    }
    return inverse?.type === 'discardDrawnClip' ? (inverse.payload.retiredTakeLanes ?? []) : [];
}

/**
 * Redo half of `drawClip`: re-creates the drawn clip and re-applies the ripple
 * plan captured at draw time. Emitted only by the `drawClip` handler's
 * `describe()` — never invoked directly. The plan is replayed verbatim so redo
 * restores exactly the forward placement regardless of the current ripple
 * preference; replaying the forward draw would re-plan against live state and
 * either miss the recorded shifts or shift clips the gesture never touched.
 */
function hasValidRestorePayload(action: RestoreDrawnClipAction): boolean {
    const { clipId, trackId, startBeat, endBeat } = action.payload;
    return (
        clipId.length > 0 &&
        trackId.length > 0 &&
        Number.isFinite(startBeat) &&
        Number.isFinite(endBeat) &&
        startBeat >= 0 &&
        endBeat > startBeat
    );
}

function clipIdExists(clipId: string): boolean {
    const state = getTrackStoreState();
    if (!state) {
        return false;
    }
    if (Array.isArray(state.ghostClips) && state.ghostClips.some((clip) => clip.id === clipId)) {
        return true;
    }
    return state.tracks.some(
        (track) =>
            track.clips.some((clip) => clip.id === clipId) ||
            track.alternatives.some((alternative) => alternative.clips.some((clip) => clip.id === clipId))
    );
}

function isValidRippleShift(
    shift: ClipRippleInsertPlanSnapshot['shiftedClips'][number],
    drawnClipId: string,
    seen: Set<string>
): boolean {
    return (
        shift.clipId.length > 0 &&
        shift.clipId !== drawnClipId &&
        !seen.has(shift.clipId) &&
        Number.isFinite(shift.origStartBeat) &&
        Number.isFinite(shift.origEndBeat)
    );
}

function rippleShiftsMatchTrack(
    track: NonNullable<ReturnType<typeof getTrackStoreState>>['tracks'][number],
    action: RestoreDrawnClipAction
): boolean {
    const plan = action.payload.ripplePlan;
    if (!plan || plan.shiftedClips.length === 0) {
        return true;
    }
    const seen = new Set<string>();
    for (const shift of plan.shiftedClips) {
        if (!isValidRippleShift(shift, action.payload.clipId, seen)) {
            return false;
        }
        seen.add(shift.clipId);
        const clip = track.clips.find((candidate) => candidate.id === shift.clipId);
        if (
            !clip ||
            clip.locked === true ||
            !Object.is(clip.startBeat, shift.origStartBeat) ||
            !Object.is(clip.endBeat, shift.origEndBeat)
        ) {
            return false;
        }
    }
    return true;
}

export const handleRestoreDrawnClip = createHandler<'restoreDrawnClip'>({
    canReportConflict: true,
    canReapplyAfterDivergence: () => true,
    validate: (action) => {
        if (!hasValidRestorePayload(action) || clipIdExists(action.payload.clipId)) {
            return false;
        }
        const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
        if (track === undefined || track.frozen === true || !getTrackEligibility(track.kind).acceptsClipAdd) {
            return false;
        }
        return rippleShiftsMatchTrack(track, action);
    },
    execute: (action) => {
        if (!hasValidRestorePayload(action) || clipIdExists(action.payload.clipId)) {
            return { status: 'conflict' };
        }
        const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
        if (track !== undefined) {
            if (
                track.frozen === true ||
                !getTrackEligibility(track.kind).acceptsClipAdd ||
                !rippleShiftsMatchTrack(track, action)
            ) {
                return { status: 'conflict' };
            }
        }
        const clip = addClip({
            id: action.payload.clipId,
            trackId: action.payload.trackId,
            startBeat: action.payload.startBeat,
            endBeat: action.payload.endBeat,
            name: action.payload.name,
            type: action.payload.type,
        });
        if (!clip) {
            return { status: 'conflict' };
        }
        const plan: ClipRippleInsertPlanSnapshot | null = action.payload.ripplePlan;
        if (plan && plan.shiftedClips.length > 0) {
            // Fresh shift objects: the snapshot is readonly, the use case's plan is not.
            rippleInsertClip({
                trackId: action.payload.trackId,
                insertDuration: action.payload.endBeat - action.payload.startBeat,
                plan: { shiftedClips: plan.shiftedClips.map((shift) => ({ ...shift })) },
            });
        }
        // The discard captured what removing this clip id retired; the redo
        // re-created the same id, so put those takes back.
        restoreTakesForClip(pendingRetiredTakeLanes(action));
        return { status: 'written' };
    },
    describe: () => ({ label: 'Restore drawn clip' }),
    undoable: false,
});
