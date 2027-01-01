import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { isGrooveTemplateAssignment } from '../../models/GrooveTemplateState';
import { canonicalizeGrooveTemplateAssignment } from '../../useCases/grooveTemplates/canonicalizeGrooveTemplateAssignment';

type ApplyGrooveAction = Extract<AppAction, { type: 'applyGroove' }>;
type RestoreGrooveAssignmentAction = Extract<AppAction, { type: 'restoreGrooveAssignment' }>;

function isMatchingInverse(action: ApplyGrooveAction, inverseAction: RestoreGrooveAssignmentAction): boolean {
    const written = canonicalizeGrooveTemplateAssignment({
        consumerType: 'clip',
        consumerId: action.payload.clipId,
        templateId: action.payload.grooveId,
        amount: action.payload.amount ?? 1,
    });
    const { consumerType, consumerId, assignment, expectedAssignment } = inverseAction.payload;
    const validPrior =
        assignment === null ||
        (isGrooveTemplateAssignment(assignment) &&
            assignment.consumerType === 'clip' &&
            assignment.consumerId === written?.consumerId);
    return (
        written !== null &&
        consumerType === 'clip' &&
        consumerId === written.consumerId &&
        valuesEqual(expectedAssignment, written) &&
        validPrior
    );
}

function isMatchingRedo(
    action: ApplyGrooveAction,
    inverseAction: RestoreGrooveAssignmentAction,
    redoAction: ApplyGrooveAction
): boolean {
    return (
        redoAction.payload.clipId === action.payload.clipId &&
        redoAction.payload.grooveId === action.payload.grooveId &&
        redoAction.payload.amount === action.payload.amount &&
        valuesEqual(redoAction.payload.expectedAssignment, inverseAction.payload.assignment)
    );
}

/**
 * A saved groove application is replayable only when its undo restores one clip assignment (or
 * none) for the clip it assigned, guarded by exactly the assignment the application wrote, and its
 * redo is the exact guarded `applyGroove` expecting that prior assignment.
 */
export function isApplyGrooveSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (
        action.type !== 'applyGroove' ||
        action.payload.expectedAssignment !== undefined ||
        inverseAction?.type !== 'restoreGrooveAssignment' ||
        redoAction?.type !== 'applyGroove'
    ) {
        return false;
    }
    return isMatchingInverse(action, inverseAction) && isMatchingRedo(action, inverseAction, redoAction);
}
