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
import { captureRecordingLaneEditValidation } from './captureRecordingLaneEditValidation';
import { isLaneTransformSessionEntry } from './validateAutomationSessionEntries';

export const handleScaleAutomation = createHandler<'scaleAutomation'>({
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
            'The automation lane changed before its values could be scaled.'
        );
        scaleAutomationValues(alpha.payload.laneId, alpha.payload.factor, alpha.payload.anchor);
        const points = getAutomationStoreState()?.lanes.find((lane) => lane.id === alpha.payload.laneId)?.points ?? [];
        return { status: 'written', commitValidation: finishRecording?.(points) };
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
