import { createHandler } from '#/utils/createHandler';

import { setMetronomeEnabled } from '../../useCases/transportControls/setMetronomeEnabled';
import { getTransportState } from '../../useCases/transportQueries/getTransportState';

import { isSetMetronomeEnabledSessionEntry } from './isTransportSettingSessionEntry';
import { projectMetronomeEnabledThroughPriorBatchActions } from './projectTransportSettingThroughPriorBatchActions';

export const handleSetMetronomeEnabled = createHandler<'setMetronomeEnabled'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedEnabled !== undefined,
    validate: (action, context) => {
        const state = getTransportState();
        if (!state) {
            return true;
        }
        const projected = projectMetronomeEnabledThroughPriorBatchActions(state.metronomeEnabled, context);
        return action.payload.expectedEnabled === undefined || projected === action.payload.expectedEnabled;
    },
    execute: (action) => {
        const state = getTransportState();
        if (!state) {
            return { status: 'no-write' };
        }
        if (action.payload.expectedEnabled !== undefined && state.metronomeEnabled !== action.payload.expectedEnabled) {
            return { status: 'conflict' };
        }
        if (state.metronomeEnabled === action.payload.enabled) {
            return { status: 'no-write' };
        }
        setMetronomeEnabled(action.payload.enabled);
        return { status: 'written' };
    },
    isNoop: (action) => {
        const state = getTransportState();
        if (!state) {
            return false;
        }
        if (action.payload.expectedEnabled !== undefined && state.metronomeEnabled !== action.payload.expectedEnabled) {
            return false;
        }
        return state.metronomeEnabled === action.payload.enabled;
    },
    describe: (action, context) => {
        const live = getTransportState()?.metronomeEnabled;
        const label = action.payload.enabled ? 'Enable metronome' : 'Disable metronome';
        if (live === undefined) {
            return { label, inverseAction: null };
        }
        const previous = projectMetronomeEnabledThroughPriorBatchActions(live, context);
        return {
            label,
            inverseAction: {
                type: 'setMetronomeEnabled',
                payload: { enabled: previous, expectedEnabled: action.payload.enabled },
            },
            redoAction: {
                type: 'setMetronomeEnabled',
                payload: { enabled: action.payload.enabled, expectedEnabled: previous },
            },
        };
    },
    undoable: true,
    validateSessionEntry: isSetMetronomeEnabledSessionEntry,
});
