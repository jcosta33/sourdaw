import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { type GrooveAssignmentActionSnapshot } from '../../events/midiAppActions';
import { isGrooveTemplateAssignment } from '../../models/GrooveTemplateState';
import { canonicalizeGrooveTemplateAssignment } from '../../useCases/grooveTemplates/canonicalizeGrooveTemplateAssignment';

type AssignAction = Extract<AppAction, { type: 'assignGrooveTemplate' }>;
type CanonicalAssignment = NonNullable<ReturnType<typeof canonicalizeGrooveTemplateAssignment>>;
type RestoreAssignmentPayload = Extract<AppAction, { type: 'restoreGrooveAssignment' }>['payload'];
type AssignPayload = AssignAction['payload'];

function isMatchingPriorAssignment(action: AssignAction, prior: GrooveAssignmentActionSnapshot | null): boolean {
    if (prior === null) {
        return true;
    }
    return (
        isGrooveTemplateAssignment(prior) &&
        prior.consumerType === action.payload.consumerType &&
        prior.consumerId === action.payload.consumerId
    );
}

function matchesCanonicalAssignLegs(
    action: AssignAction,
    inverse: RestoreAssignmentPayload,
    redo: AssignPayload,
    canonical: CanonicalAssignment
): boolean {
    return (
        inverse.consumerType === action.payload.consumerType &&
        inverse.consumerId === action.payload.consumerId &&
        valuesEqual(inverse.expectedAssignment, canonical) &&
        isMatchingPriorAssignment(action, inverse.assignment) &&
        valuesEqual(redo.expectedAssignment, inverse.assignment) &&
        redo.consumerType === canonical.consumerType &&
        redo.consumerId === canonical.consumerId &&
        redo.templateId === canonical.templateId &&
        redo.amount === canonical.amount
    );
}

/**
 * A saved assignment is replayable when its undo restores the prior consumer assignment only
 * while the canonical target assignment still holds, and its redo re-applies that canonical
 * assignment guarded on the same prior assignment. Non-canonical requests describe no legs.
 */
export function isAssignGrooveTemplateSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'assignGrooveTemplate') {
        return false;
    }
    const canonical = canonicalizeGrooveTemplateAssignment(action.payload);
    if (canonical === null) {
        return inverseAction === null && redoAction === undefined;
    }
    if (inverseAction?.type !== 'restoreGrooveAssignment' || redoAction?.type !== 'assignGrooveTemplate') {
        return false;
    }
    return matchesCanonicalAssignLegs(action, inverseAction.payload, redoAction.payload, canonical);
}

export function isRenameGrooveTemplateSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'renameGrooveTemplate') {
        return false;
    }
    if (inverseAction === null) {
        return redoAction === undefined;
    }
    if (inverseAction.type !== 'restoreGrooveTemplateName' || redoAction?.type !== 'renameGrooveTemplate') {
        return false;
    }
    const inverse = inverseAction.payload;
    const redo = redoAction.payload;
    return (
        inverse.templateId === action.payload.templateId &&
        redo.templateId === action.payload.templateId &&
        inverse.expectedName === redo.name &&
        inverse.name === redo.expectedName
    );
}
