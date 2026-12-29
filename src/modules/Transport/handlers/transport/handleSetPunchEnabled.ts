import { createHandler } from '#/utils/createHandler';

import { setPunchEnabled } from '../../useCases/transportControls/setPunchEnabled';
import { getTransportState } from '../../useCases/transportQueries/getTransportState';

import { isSetPunchEnabledSessionEntry } from './isTransportSettingSessionEntry';
import { projectPunchEnabledThroughPriorBatchActions } from './projectTransportSettingThroughPriorBatchActions';

export const handleSetPunchEnabled = createHandler<'setPunchEnabled'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedEnabled !== undefined,
    validate: (action, context) => {
        const state = getTransportState();
        if (!state) {
            return true;
        }
        const projected = projectPunchEnabledThroughPriorBatchActions(state.punchInEnabled, context);
        if (projected === action.payload.enabled) {
            return true;
        }
        if (action.payload.expectedEnabled !== undefined && projected !== action.payload.expectedEnabled) {
            return false;
        }
        return !state.isPlaying && !state.isRecording;
    },
    execute: (action) => setPunchEnabled(action.payload),
    isNoop: (action) => getTransportState()?.punchInEnabled === action.payload.enabled,
    describe: (action, context) => {
        const live = getTransportState()?.punchInEnabled;
        const label = action.payload.enabled ? 'Enable Punch In/Out' : 'Disable Punch In/Out';
        if (live === undefined) {
            return { label, inverseAction: null };
        }
        const previous = projectPunchEnabledThroughPriorBatchActions(live, context);
        return {
            label,
            inverseAction: {
                type: 'setPunchEnabled',
                payload: { enabled: previous, expectedEnabled: action.payload.enabled },
            },
            redoAction: {
                type: 'setPunchEnabled',
                payload: { enabled: action.payload.enabled, expectedEnabled: previous },
            },
        };
    },
    undoable: true,
    validateSessionEntry: isSetPunchEnabledSessionEntry,
});
