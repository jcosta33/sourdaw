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
import { captureRecordingLaneEditValidation } from './captureRecordingLaneEditValidation';
import { isLaneTransformSessionEntry } from './validateAutomationSessionEntries';

export const handleInvertAutomation = createHandler<'invertAutomation'>({
    canReportConflict: true,
    validate: validateTransformAction,
    canReapplyAfterDivergence: canReapplyTransformAfterDivergence,
    execute: (alpha, context) => {
        const conflict = findTransformConflict(alpha);
        if (conflict) {
            return conflict;
        }
        const finishRecording = captureRecordingLaneEditValidation(
            alpha.payload.laneId,
            context,
            'The automation lane changed before its values could be inverted.'
        );
        invertAutomation(alpha.payload.laneId);
        const lane = getAutomationStoreState()?.lanes.find((candidate) => candidate.id === alpha.payload.laneId);
        return { status: 'written', commitValidation: finishRecording?.(lane?.points ?? []) };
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
