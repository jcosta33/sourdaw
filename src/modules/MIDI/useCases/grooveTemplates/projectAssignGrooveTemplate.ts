import { type AppAction } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import {
    type GrooveTemplateAssignment,
    type GrooveTemplateState,
    isGrooveAssignmentUnchanged,
} from '../../models/GrooveTemplateState';

import { canonicalizeGrooveTemplateAssignment } from './canonicalizeGrooveTemplateAssignment';
import { getGrooveAssignment } from './getGrooveAssignment';

function applyValidatedAssignment(
    state: GrooveTemplateState,
    assignment: GrooveTemplateAssignment | null
): GrooveTemplateState {
    if (assignment === null || !state.templates.some((template) => template.id === assignment.templateId)) {
        return state;
    }
    const others = state.assignments.filter(
        (candidate) =>
            candidate.consumerType !== assignment.consumerType || candidate.consumerId !== assignment.consumerId
    );
    return { ...state, assignments: [...others, assignment] };
}

export function projectAssignGrooveTemplate(
    state: GrooveTemplateState,
    action: Extract<AppAction, { type: 'assignGrooveTemplate' }>
): GrooveTemplateState {
    const current = getGrooveAssignment(action.payload, state);
    if (
        action.payload.expectedAssignment !== undefined &&
        !valuesEqual(current ?? null, action.payload.expectedAssignment)
    ) {
        return state;
    }
    const canonical = canonicalizeGrooveTemplateAssignment(action.payload);
    if (canonical === null || isGrooveAssignmentUnchanged(current, canonical)) {
        return state;
    }
    return applyValidatedAssignment(state, canonical);
}
