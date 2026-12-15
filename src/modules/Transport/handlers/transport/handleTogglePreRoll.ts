import { createHandler } from '#/utils/createHandler';

import { setPreRollEnabled } from '../../useCases/transportControls/setPreRollEnabled';
import { getTransportState } from '../../useCases/transportQueries/getTransportState';

import { projectEnabledThroughPriorBatchActions } from './projectCountInAndPreRollThroughPriorBatchActions';

const NO_TRANSPORT_REASON = 'Transport state is not available';

export const handleTogglePreRoll = createHandler<'togglePreRoll'>({
    // Only a restore guarded by the state it expects can be replayed after divergence.
    canReapplyAfterDivergence: (action) => action.payload?.expectedEnabled !== undefined,
    // Conflicts when `expectedEnabled` no longer matches the live pre-roll; proven by the `canReportConflict` registry honesty spec.
    canReportConflict: true,
    validate: () => getTransportState() !== null,
    validationRefusalReason: () => (getTransportState() === null ? NO_TRANSPORT_REASON : null),
    execute: (action) => {
        if (!getTransportState()) {
            return { status: 'no-write' };
        }
        return setPreRollEnabled({
            // A saved toggle that states no wanted value flips the live state, as the bare toggle always did.
            enabled: action.payload?.enabled ?? !getTransportState()?.preRollEnabled,
            expectedEnabled: action.payload?.expectedEnabled,
        });
    },
    isNoop: (action) => {
        const state = getTransportState();
        if (!state) {
            return true;
        }
        const wanted = action.payload?.enabled;
        if (wanted === undefined) {
            return false;
        }
        if (action.payload?.expectedEnabled !== undefined && state.preRollEnabled !== action.payload.expectedEnabled) {
            return false;
        }
        return state.preRollEnabled === wanted;
    },
    describe: (action, context) => {
        const live = getTransportState()?.preRollEnabled;
        if (live === undefined) {
            return { label: 'Toggle pre-roll', inverseAction: null };
        }
        // Both legs name the state they expect, so a later edit conflicts instead of being overwritten.
        const previous = projectEnabledThroughPriorBatchActions('preRoll', live, context);
        const next = action.payload?.enabled ?? !previous;
        // Pin the flip so execution, the recorded entry and the saved session all see the explicit state.
        action.payload = { ...action.payload, enabled: next };
        return {
            label: next ? 'Enable pre-roll' : 'Disable pre-roll',
            inverseAction: { type: 'togglePreRoll', payload: { enabled: previous, expectedEnabled: next } },
            redoAction: { type: 'togglePreRoll', payload: { enabled: next, expectedEnabled: previous } },
        };
    },
    undoable: true,
});
