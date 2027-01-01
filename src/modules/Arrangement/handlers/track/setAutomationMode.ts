import { createHandler } from '#/utils/createHandler';
import { type HandlerValidationContext } from '#/utils/handlerContract';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { finalizeDeferredTouchAutomation } from '../../useCases/toggleTrackState/finalizeDeferredTouchAutomation';
import { setAutomationMode } from '../../useCases/toggleTrackState/setAutomationMode';
import { getPlannedTrackState } from '../getPlannedTrackState';

import { createGuardedTrackPropertySessionEntryValidator } from './isGuardedTrackPropertySessionEntry';

function readTrackForDescribe(trackId: string, context: HandlerValidationContext | undefined) {
    if (context) {
        return getPlannedTrackState(context, trackId);
    }
    return getTrackStoreState()?.tracks.find((candidate) => candidate.id === trackId) ?? null;
}

const isSetAutomationModeSessionEntry = createGuardedTrackPropertySessionEntryValidator({
    readPayload: (action) => (action?.type === 'setAutomationMode' ? action.payload : null),
    readValue: (payload) => payload.mode,
    readExpected: (payload) => payload.expectedMode,
    forbidForwardGuard: false,
});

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
    validateSessionEntry: isSetAutomationModeSessionEntry,
    execute: (action, context) => {
        const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
        if (action.payload.expectedMode !== undefined && track?.automationMode !== action.payload.expectedMode) {
            return { status: 'conflict' };
        }
        if (!track) {
            return { status: 'no-write' };
        }
        const wasTouch = track.automationMode === 'touch';
        setAutomationMode(action.payload.trackId, action.payload.mode, { deferTouchFinalization: true });
        if (wasTouch && action.payload.mode === 'read' && context?.executionMode !== 'isolated-preview') {
            function finalizeAfterCommit(): void {
                finalizeDeferredTouchAutomation(action.payload.trackId);
            }
            return {
                status: 'written',
                afterCommit: finalizeAfterCommit,
                afterAmbiguousCommit: finalizeAfterCommit,
            };
        }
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
        const label = `Set automation mode: ${action.payload.mode}`;
        const track = readTrackForDescribe(action.payload.trackId, context);
        if (!track) {
            return { label, inverseAction: null };
        }
        return {
            label,
            inverseAction: {
                type: 'setAutomationMode',
                payload: {
                    trackId: action.payload.trackId,
                    mode: track.automationMode,
                    expectedMode: action.payload.mode,
                },
            },
            redoAction: {
                type: 'setAutomationMode',
                payload: {
                    trackId: action.payload.trackId,
                    mode: action.payload.mode,
                    expectedMode: track.automationMode,
                },
            },
        };
    },
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});
