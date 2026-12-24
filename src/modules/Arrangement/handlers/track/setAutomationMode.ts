import { createHandler } from '#/utils/createHandler';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { setAutomationMode } from '../../useCases/toggleTrackState/setAutomationMode';
import { getPlannedTrackState } from '../getPlannedTrackState';

export const handleSetAutomationMode = createHandler<'setAutomationMode'>({
    // Conflicts when `expectedMode` no longer matches the live track. Proven by
    // the `canReportConflict` registry honesty spec; undo/redo step-over (#2881/#2878) relies on it.
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedMode !== undefined,
    validate: (action, context) => {
        const currentMode = getPlannedTrackState(context, action.payload.trackId)?.automationMode;
        return (
            currentMode !== undefined &&
            (action.payload.expectedMode === undefined || currentMode === action.payload.expectedMode)
        );
    },
    execute: (action) => {
        const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
        if (action.payload.expectedMode !== undefined && track?.automationMode !== action.payload.expectedMode) {
            return { status: 'conflict' };
        }
        if (!track) {
            return { status: 'no-write' };
        }
        setAutomationMode(action.payload.trackId, action.payload.mode);
        return { status: 'written' };
    },
    isNoop: (action) => {
        const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
        if (action.payload.expectedMode !== undefined && track?.automationMode !== action.payload.expectedMode) {
            return false;
        }
        return !track || track.automationMode === action.payload.mode;
    },
    describe: (action, context) => {
        const track = context
            ? getPlannedTrackState(context, action.payload.trackId)
            : getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
        return {
            label: `Set automation mode: ${action.payload.mode}`,
            inverseAction: track
                ? {
                      type: 'setAutomationMode',
                      payload: {
                          trackId: action.payload.trackId,
                          mode: track.automationMode,
                          expectedMode: action.payload.mode,
                      },
                  }
                : null,
            redoAction: track
                ? {
                      type: 'setAutomationMode',
                      payload: {
                          trackId: action.payload.trackId,
                          mode: action.payload.mode,
                          expectedMode: track.automationMode,
                      },
                  }
                : undefined,
        };
    },
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});
