import { createHandler } from '#/utils/createHandler';

import { scaleAutomationValues } from '../../useCases/automation/scaleAutomationValues';
import { getAutomationStoreState } from '../../useCases/getAutomationStoreState';

import {
    canReapplyTransformAfterDivergence,
    describeGuardedLaneTransformUndo,
    findTransformConflict,
    isTransformExpectedPointsDiverged,
    validateTransformAction,
} from './automationTransformUndo';
import { isLaneTransformSessionEntry } from './validateAutomationSessionEntries';

export const handleScaleAutomation = createHandler<'scaleAutomation'>({
    canReportConflict: true,
    validate: validateTransformAction,
    canReapplyAfterDivergence: canReapplyTransformAfterDivergence,
    execute: (alpha) => {
        const conflict = findTransformConflict(alpha);
        if (conflict) {
            return conflict;
        }
        scaleAutomationValues(alpha.payload.laneId, alpha.payload.factor, alpha.payload.anchor);
        return { status: 'written' };
    },
    isNoop: (action) => {
        if (isTransformExpectedPointsDiverged(action)) {
            return false;
        }
        const lane = getAutomationStoreState()?.lanes.find((candidate) => candidate.id === action.payload.laneId);
        return !lane || lane.points.length === 0 || action.payload.factor === 1;
    },
    // Pre-execute snapshot of the lane's points; undo restores them. See
    // describeGuardedLaneTransformUndo.
    describe: (alpha, context) =>
        describeGuardedLaneTransformUndo(
            alpha,
            `Scale automation ×${alpha.payload.factor}`,
            {
                type: 'scale',
                factor: alpha.payload.factor,
                anchor: alpha.payload.anchor,
            },
            context
        ),
    validateSessionEntry: isLaneTransformSessionEntry,
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});
