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
import { captureRecordingLaneEditValidation } from './captureRecordingLaneEditValidation';
import { isLaneTransformSessionEntry } from './validateAutomationSessionEntries';

export const handleQuantizeAutomation = createHandler<'quantizeAutomation'>({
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
            'The automation lane changed before its beats could be quantized.'
        );
        quantizeAutomationBeats(alpha.payload.laneId, alpha.payload.gridSize);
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
