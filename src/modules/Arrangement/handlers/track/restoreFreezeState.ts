import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type FreezeStateSnapshot } from '../../events/arrangementTrackSnapshots';
import { freezeStateSnapshotMatches } from '../../useCases/freezeBounce/freezeStateSnapshotMatches';
import {
    FREEZE_REFUSED_WHILE_RECORDING_MESSAGE,
    isFreezeRefusedWhileRecording,
} from '../../useCases/freezeBounce/isFreezeRefusedWhileRecording';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { updateTrack } from '../../useCases/updateTrack';
import { getPlannedTrackState } from '../getPlannedTrackState';

import { describeMissingTrack } from './readPlannedDisplayTrack';

/**
 * Inverse and redo of `freezeTrack` and `unfreezeTrack`, guarded on the take the forward
 * action left behind. Restores the whole freeze aggregate rather than re-running either
 * operation: re-freezing would re-render and mint a different take, and a bare unfreeze
 * would collapse a `stale` or `error` state the freeze found. Failed Freeze also
 * settles its diagnostic through this action independently of its aborted render
 * transaction. Neither a replay nor a failed render creates another undo entry.
 */
function findMissingTrackRefusal(
    action: Extract<AppAction, { type: 'restoreFreezeState' }>,
    context?: HandlerValidationContext
): string | null {
    if (context && getPlannedTrackState(context, action.payload.trackId) === null) {
        return describeMissingTrack(action.payload.trackId);
    }
    return null;
}

function copyRenderSettings(
    snapshot: FreezeStateSnapshot['freezeState']
): Pick<FreezeStateSnapshot['freezeState'], 'renderSettings'> {
    if (snapshot.renderSettings === undefined) {
        return {};
    }
    return { renderSettings: { ...snapshot.renderSettings } };
}

export const handleRestoreFreezeState = createHandler<'restoreFreezeState'>({
    // Conflicts when the live freeze take diverged from `expected`. Proven by
    // the `canReportConflict` registry honesty spec; undo/redo step-over (#2881/#2878) relies on it.
    canReportConflict: true,
    // Every restore names the state it expects and reports a conflict instead of overwriting a newer edit,
    // so an atomic batch may compensate with it and a replay may reapply it after divergence.
    canReapplyAfterDivergence: () => true,
    // A restore of a track the batch no longer holds is refused; whether the take still matches is a
    // conflict `execute` reports against the live track, which the batch cannot know ahead of time.
    validate: (action, context) => getPlannedTrackState(context, action.payload.trackId) !== null,
    validationRefusalReason: findMissingTrackRefusal,
    execute: (action) => {
        const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
        if (!track || !freezeStateSnapshotMatches(track, action.payload.expected)) {
            return { status: 'conflict' };
        }
        if (freezeStateSnapshotMatches(track, action.payload.replacement)) {
            return { status: 'no-write' };
        }
        const replacement = action.payload.replacement;
        // A redo of a freeze or an undo of an unfreeze re-freezes through this action, so it owes
        // the recording check `freezeTrack` makes, keyed on what the write sets (`frozen`, which a
        // stale or error take also carries). A blocked conflict leaves the history entry in place and
        // makes undo and redo step over nothing, so it stays replayable once the recording stops.
        if (replacement.frozen && isFreezeRefusedWhileRecording(track.id)) {
            notifyUser(FREEZE_REFUSED_WHILE_RECORDING_MESSAGE, 'warning');
            return { status: 'conflict', reason: FREEZE_REFUSED_WHILE_RECORDING_MESSAGE, blocked: true };
        }
        updateTrack(track.id, (candidate) => ({
            ...candidate,
            frozen: replacement.frozen,
            frozenBufferId: replacement.frozenBufferId,
            freezeState: {
                ...replacement.freezeState,
                ...copyRenderSettings(replacement.freezeState),
            },
        }));
        return { status: 'written' };
    },
    describe: () => ({ label: 'Restore freeze state', inverseAction: null }),
    isNoop: (action) => {
        const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
        return track !== undefined && freezeStateSnapshotMatches(track, action.payload.replacement);
    },
    undoable: false,
});
