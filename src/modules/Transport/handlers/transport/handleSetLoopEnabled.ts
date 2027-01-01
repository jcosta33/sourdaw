import { createHandler } from '#/utils/createHandler';

import {
    type LoopEnableRegion,
    resolveLoopEnableRegion,
} from '../../useCases/transportControls/resolveLoopEnableRegion';
import { setLoopEnabled } from '../../useCases/transportControls/setLoopEnabled';
import { getTransportState } from '../../useCases/transportQueries/getTransportState';

import { isSetLoopEnabledSessionEntry } from './isLoopRegionSessionEntry';
import { readPlannedTimeSignatureChanges } from './plannedTimeSignatureChanges';
import { projectLoopStateThroughPriorBatchActions } from './projectTransportSettingThroughPriorBatchActions';

export const handleSetLoopEnabled = createHandler<'setLoopEnabled'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedEnabled !== undefined,
    validate: (action, context) => {
        const live = getTransportState();
        if (!live) {
            return true;
        }
        const projected = projectLoopStateThroughPriorBatchActions(live, context);
        return action.payload.expectedEnabled === undefined || projected.isLooping === action.payload.expectedEnabled;
    },
    execute: (action) => {
        const state = getTransportState();
        if (!state) {
            return { status: 'no-write' };
        }
        if (action.payload.expectedEnabled !== undefined && state.isLooping !== action.payload.expectedEnabled) {
            return { status: 'conflict' };
        }
        const applied = setLoopEnabled(action.payload.enabled);
        if (!applied) {
            return { status: 'no-write' };
        }
        return { status: 'written' };
    },
    isNoop: (action) => {
        const state = getTransportState();
        if (!state) {
            return false;
        }
        if (action.payload.expectedEnabled !== undefined && state.isLooping !== action.payload.expectedEnabled) {
            return false;
        }
        return state.isLooping === action.payload.enabled;
    },
    describe: (action, context) => {
        const live = getTransportState();
        const label = action.payload.enabled ? 'Enable loop' : 'Disable loop';
        if (!live) {
            return { label, inverseAction: null };
        }
        const previous = projectLoopStateThroughPriorBatchActions(live, context);
        let region: LoopEnableRegion | null = null;
        if (action.payload.enabled) {
            region = resolveLoopEnableRegion(previous, readPlannedTimeSignatureChanges(context));
        }
        if (!region) {
            return {
                label,
                inverseAction: {
                    type: 'setLoopEnabled',
                    payload: { enabled: previous.isLooping, expectedEnabled: action.payload.enabled },
                },
                redoAction: {
                    type: 'setLoopEnabled',
                    payload: { enabled: action.payload.enabled, expectedEnabled: previous.isLooping },
                },
            };
        }
        const before = { loopStart: previous.loopStart, loopEnd: previous.loopEnd, isLooping: previous.isLooping };
        const after = { ...region, isLooping: true };
        return {
            label,
            inverseAction: { type: 'restoreLoopRegion', payload: { expected: after, replacement: before } },
            redoAction: { type: 'restoreLoopRegion', payload: { expected: before, replacement: after } },
        };
    },
    undoable: true,
    validateSessionEntry: isSetLoopEnabledSessionEntry,
});
