import { createHandler } from '#/utils/createHandler';

import { setCountInBars } from '../../useCases/transportControls/setCountInBars';
import { getTransportState } from '../../useCases/transportQueries/getTransportState';

import { projectBarsThroughPriorBatchActions } from './projectCountInAndPreRollThroughPriorBatchActions';
import { isRequestableTransportBars, transportBarsRefusalReason } from './transportBarsRequest';

export const handleSetCountInBars = createHandler<'setCountInBars'>({
    // Only a restore guarded by the bar count it expects can be replayed after divergence.
    canReapplyAfterDivergence: (alpha) => alpha.payload.expectedBars !== undefined,
    // Conflicts when `expectedBars` no longer matches the live count-in; proven by the `canReportConflict` registry honesty spec.
    canReportConflict: true,
    validate: (alpha) => getTransportState() !== null && isRequestableTransportBars(alpha.payload.bars),
    validationRefusalReason: (alpha) => {
        if (getTransportState() === null) {
            return 'Transport state is not available';
        }
        return transportBarsRefusalReason(alpha.payload.bars);
    },
    // A written change reports nothing, as an unconditional write always has; only a refusal reports a status.
    execute: (alpha) => {
        if (!isRequestableTransportBars(alpha.payload.bars)) {
            return { status: 'conflict', reason: transportBarsRefusalReason(alpha.payload.bars) ?? undefined };
        }
        const result = setCountInBars(alpha.payload.bars, alpha.payload.expectedBars);
        return result.status === 'written' ? undefined : result;
    },
    isNoop: (alpha) => {
        const live = getTransportState()?.countInBars;
        if (live === undefined) {
            return false;
        }
        // A diverged guard must reach `execute` to be reported as a conflict;
        // treating it as a no-op would swallow the divergence silently.
        if (alpha.payload.expectedBars !== undefined && live !== alpha.payload.expectedBars) {
            return false;
        }
        return live === alpha.payload.bars;
    },
    describe: (alpha, context) => {
        const live = getTransportState()?.countInBars;
        const { bars } = alpha.payload;
        const label = `Set count-in to ${bars} bars`;
        if (live === undefined || !isRequestableTransportBars(bars)) {
            return { label, inverseAction: null };
        }
        // Both legs name the bar count they expect, so a later edit conflicts instead of being overwritten.
        const previous = projectBarsThroughPriorBatchActions('countIn', live, context);
        return {
            label,
            inverseAction: { type: 'setCountInBars', payload: { bars: previous, expectedBars: bars } },
            redoAction: { type: 'setCountInBars', payload: { bars, expectedBars: previous } },
        };
    },
    undoable: true,
});
