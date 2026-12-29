import { createHandler } from '#/utils/createHandler';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { setTrackInput } from '../../useCases/setTrackInput';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

function matchesExpectedInput(trackId: string, expectedInputId: string | null | undefined): boolean {
    if (expectedInputId === undefined) {
        return true;
    }
    const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === trackId);
    return track !== undefined && track.inputId === expectedInputId;
}

export const handleSetTrackInput = createHandler<'setTrackInput'>({
    canReportConflict: true,
    batchExecution: 'singleton',
    canReapplyAfterDivergence: (action) => action.payload.expectedInputId !== undefined,
    validate: (action) => matchesExpectedInput(action.payload.trackId, action.payload.expectedInputId),
    execute: (action) => {
        if (!matchesExpectedInput(action.payload.trackId, action.payload.expectedInputId)) {
            return { status: 'conflict' };
        }
        return toHandlerExecutionResult(setTrackInput(action.payload.trackId, action.payload.inputId));
    },
    describe: (action) => {
        const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
        return {
            label: 'Set track input',
            inverseAction: track
                ? {
                      type: 'restoreTrackInput',
                      payload: {
                          trackId: track.id,
                          expected: action.payload.inputId,
                          replacement: track.inputId,
                      },
                  }
                : null,
            redoAction: track
                ? {
                      type: 'restoreTrackInput',
                      payload: {
                          trackId: track.id,
                          expected: track.inputId,
                          replacement: action.payload.inputId,
                      },
                  }
                : action,
        };
    },
    isNoop: (action) => {
        if (!matchesExpectedInput(action.payload.trackId, action.payload.expectedInputId)) {
            return false;
        }
        return (
            getTrackStoreState()?.tracks.find((track) => track.id === action.payload.trackId)?.inputId ===
            action.payload.inputId
        );
    },
    undoable: true,
});
