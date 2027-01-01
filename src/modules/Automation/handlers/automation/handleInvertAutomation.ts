import { createHandler } from '#/utils/createHandler';

import { invertAutomation } from '../../useCases/automation/invertAutomation';
import { getAutomationStoreState } from '../../useCases/getAutomationStoreState';

import {
    canReapplyTransformAfterDivergence,
    describeGuardedLaneTransformUndo,
    findTransformConflict,
    isTransformExpectedPointsDiverged,
    validateTransformAction,
} from './automationTransformUndo';
import { isLaneTransformSessionEntry } from './validateAutomationSessionEntries';

export const handleInvertAutomation = createHandler<'invertAutomation'>({
    canReportConflict: true,
    validate: validateTransformAction,
    canReapplyAfterDivergence: canReapplyTransformAfterDivergence,
    execute: (alpha) => {
        const conflict = findTransformConflict(alpha);
        if (conflict) {
            return conflict;
        }
        invertAutomation(alpha.payload.laneId);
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
        describeGuardedLaneTransformUndo(alpha, 'Invert automation', { type: 'invert' }, context),
    validateSessionEntry: isLaneTransformSessionEntry,
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});
