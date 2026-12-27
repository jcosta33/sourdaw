import { createHandler } from '#/utils/createHandler';

import { thinAutomationPoints } from '../../useCases/automation/thinAutomationPoints';
import { getAutomationStoreState } from '../../useCases/getAutomationStoreState';

import {
    canReapplyTransformAfterDivergence,
    describeGuardedLaneTransformUndo,
    findTransformConflict,
    isTransformExpectedPointsDiverged,
    validateTransformAction,
} from './automationTransformUndo';
import { isLaneTransformSessionEntry } from './validateAutomationSessionEntries';

export const handleThinAutomation = createHandler<'thinAutomation'>({
    canReportConflict: true,
    validate: validateTransformAction,
    canReapplyAfterDivergence: canReapplyTransformAfterDivergence,
    execute: (alpha) => {
        const conflict = findTransformConflict(alpha);
        if (conflict) {
            return conflict;
        }
        thinAutomationPoints(alpha.payload.laneId, alpha.payload.tolerance);
        return { status: 'written' };
    },
    isNoop: (action) => {
        if (isTransformExpectedPointsDiverged(action)) {
            return false;
        }
        const lane = getAutomationStoreState()?.lanes.find((candidate) => candidate.id === action.payload.laneId);
        return !lane || lane.points.length <= 2;
    },
    // Pre-execute snapshot of the lane's points; undo restores them. See
    // describeGuardedLaneTransformUndo.
    describe: (alpha, context) =>
        describeGuardedLaneTransformUndo(
            alpha,
            'Thin automation points',
            {
                type: 'thin',
                tolerance: alpha.payload.tolerance,
            },
            context
        ),
    validateSessionEntry: isLaneTransformSessionEntry,
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});
