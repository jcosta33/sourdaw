import { createHandler } from '#/utils/createHandler';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { setTrackInput } from '../../useCases/setTrackInput';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { readPlannedDisplayTrack } from './readPlannedDisplayTrack';

/**
 * Inverse of `setTrackInput`, guarded against a newer input change. Only ever dispatched
 * as an inverse or redo action (with `skipUndo`) from the undo engine, so it is not
 * itself undoable.
 */
export const handleRestoreTrackInput = createHandler<'restoreTrackInput'>({
    canReportConflict: true,
    canReapplyAfterDivergence: () => true,
    validate: (action, context) => {
        const track = readPlannedDisplayTrack(action.payload.trackId, context);
        if (track === null) {
            return false;
        }
        let plannedInputId = track.inputId;
        for (const prior of context.actions.slice(0, context.actionIndex)) {
            if (prior.type === 'setTrackInput' && prior.payload.trackId === action.payload.trackId) {
                plannedInputId = prior.payload.inputId;
            } else if (prior.type === 'restoreTrackInput' && prior.payload.trackId === action.payload.trackId) {
                plannedInputId = prior.payload.replacement;
            }
        }
        return plannedInputId === action.payload.expected;
    },
    execute: (action) => {
        const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
        if (!track || track.inputId !== action.payload.expected) {
            return { status: 'conflict' };
        }
        if (track.inputId === action.payload.replacement) {
            return { status: 'no-write' };
        }
        return toHandlerExecutionResult(setTrackInput(track.id, action.payload.replacement));
    },
    describe: () => ({ label: 'Restore track input', inverseAction: null }),
    isNoop: (action) => {
        const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
        return (
            track !== undefined &&
            track.inputId === action.payload.expected &&
            track.inputId === action.payload.replacement
        );
    },
    undoable: false,
});
