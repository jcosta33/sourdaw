import { createHandler } from '#/utils/createHandler';

import { quantizeAutomationBeats } from '../../useCases/automation/quantizeAutomationBeats';
import { getAutomationStoreState } from '../../useCases/getAutomationStoreState';

import {
    canReapplyTransformAfterDivergence,
    describeGuardedLaneTransformUndo,
    findTransformConflict,
    isTransformExpectedPointsDiverged,
    validateTransformAction,
} from './automationTransformUndo';
import { isLaneTransformSessionEntry } from './validateAutomationSessionEntries';

export const handleQuantizeAutomation = createHandler<'quantizeAutomation'>({
    canReportConflict: true,
    validate: validateTransformAction,
    canReapplyAfterDivergence: canReapplyTransformAfterDivergence,
    execute: (alpha) => {
        const conflict = findTransformConflict(alpha);
        if (conflict) {
            return conflict;
        }
        quantizeAutomationBeats(alpha.payload.laneId, alpha.payload.gridSize);
        return { status: 'written' };
    },
    isNoop: (action) => {
        if (isTransformExpectedPointsDiverged(action)) {
            return false;
        }
        const lane = getAutomationStoreState()?.lanes.find((candidate) => candidate.id === action.payload.laneId);
        return !lane || lane.points.length === 0;
    },
    // Pre-execute snapshot of the lane's points; undo restores them. See
    // describeGuardedLaneTransformUndo.
    describe: (alpha, context) =>
        describeGuardedLaneTransformUndo(
            alpha,
            `Quantize automation to ${alpha.payload.gridSize} beats`,
            {
                type: 'quantize',
                gridSize: alpha.payload.gridSize,
            },
            context
        ),
    validateSessionEntry: isLaneTransformSessionEntry,
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});
