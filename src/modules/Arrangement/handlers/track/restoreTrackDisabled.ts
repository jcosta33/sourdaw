import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { disableTrack } from '../../useCases/toggleTrackState/disableTrack';

import { describeMissingTrack, readPlannedDisplayTrack } from './readPlannedDisplayTrack';

type RestoreTrackDisabledAction = Extract<AppAction, { type: 'restoreTrackDisabled' }>;

function findRefusal(action: RestoreTrackDisabledAction, context?: HandlerValidationContext): string | null {
    const track = readPlannedDisplayTrack(action.payload.trackId, context);
    if (track === null) {
        return describeMissingTrack(action.payload.trackId);
    }
    return track.disabled === action.payload.expected
        ? null
        : `Track "${action.payload.trackId}" was enabled or disabled after the edit this restores`;
}

/**
 * Inverse of `disableTrack`, guarded against a newer edit. Only ever dispatched as an
 * inverse or redo action (with `skipUndo`) from the undo engine, so it is not itself
 * undoable.
 */
export const handleRestoreTrackDisabled = createHandler<'restoreTrackDisabled'>({
    // Conflicts when `expected` no longer matches the live track. Proven by
    // the `canReportConflict` registry honesty spec; undo/redo step-over (#2881/#2878) relies on it.
    canReportConflict: true,
    // Every restore names the state it expects and reports a conflict instead of overwriting a newer edit,
    // so an atomic batch may compensate with it and a replay may reapply it after divergence.
    canReapplyAfterDivergence: () => true,
    validate: (action, context) => findRefusal(action, context) === null,
    validationRefusalReason: findRefusal,
    execute: (action) => {
        const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
        if (!track || track.disabled !== action.payload.expected) {
            return { status: 'conflict' };
        }
        if (track.disabled === action.payload.replacement) {
            return { status: 'no-write' };
        }
        disableTrack(track.id, action.payload.replacement);
        return { status: 'written' };
    },
    describe: () => ({ label: 'Restore track disabled state', inverseAction: null }),
    isNoop: (action) => {
        const disabled = getTrackStoreState()?.tracks.find((track) => track.id === action.payload.trackId)?.disabled;
        return disabled === action.payload.expected && disabled === action.payload.replacement;
    },
    undoable: false,
});
