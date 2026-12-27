import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { setTrackInput } from '../../useCases/setTrackInput';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { readPlannedDisplayTrack } from './readPlannedDisplayTrack';

function isTrackCreationOrRestoreFor(prior: AppAction, trackId: string): boolean {
    if (prior.type === 'addTrack') {
        return prior.payload.id === trackId;
    }
    if (prior.type === 'createBus') {
        return prior.payload.busId === trackId;
    }
    if (prior.type === 'createFolder') {
        return prior.payload.folderTrackId === trackId;
    }
    if (prior.type === 'duplicateTrack') {
        return prior.payload.targetTrackId === trackId;
    }
    if (prior.type === 'restoreTrack') {
        return prior.payload.trackId === trackId;
    }
    if (prior.type === 'restoreTracks') {
        return prior.payload.restores.some((entry) => entry.trackId === trackId);
    }
    return false;
}

function isTrackRemovalFor(prior: AppAction, trackId: string): boolean {
    if (prior.type === 'removeTrack' || prior.type === 'discardCreatedTrack') {
        return prior.payload.trackId === trackId;
    }
    if (prior.type === 'removeAllTracks') {
        return true;
    }
    if (prior.type === 'discardCreatedTracks') {
        return prior.payload.trackIds.includes(trackId);
    }
    if (prior.type === 'discardImportedStemSet') {
        return prior.payload.folderId === trackId || prior.payload.stemTrackIds.includes(trackId);
    }
    if (prior.type === 'restoreTrackGroupMemberships') {
        return prior.payload.removeFolderId === trackId || prior.payload.restoreFolder?.id === trackId;
    }
    return false;
}

function findLastLifecycleIndex(actions: readonly AppAction[], actionIndex: number, trackId: string): number {
    for (let index = actionIndex - 1; index >= 0; index -= 1) {
        const prior = actions[index];
        if (prior && (isTrackCreationOrRestoreFor(prior, trackId) || isTrackRemovalFor(prior, trackId))) {
            return index;
        }
    }
    return -1;
}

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
        const lastLifecycleIndex = findLastLifecycleIndex(context.actions, context.actionIndex, action.payload.trackId);
        let plannedInputId = track.inputId;
        for (const prior of context.actions.slice(lastLifecycleIndex + 1, context.actionIndex)) {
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
