import { type AppAction } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { type GrooveTemplateAssignment, type GrooveTemplateState } from '../../models/GrooveTemplateState';

import { canonicalizeGrooveTemplateAssignment } from './canonicalizeGrooveTemplateAssignment';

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
    if (action.payload.expectedAssignment !== undefined) {
        const current =
            state.assignments.find(
                (candidate) =>
                    candidate.consumerType === action.payload.consumerType &&
                    candidate.consumerId === action.payload.consumerId
            ) ?? null;
        if (!valuesEqual(current, action.payload.expectedAssignment)) {
            return state;
        }
    }
    return applyValidatedAssignment(state, canonicalizeGrooveTemplateAssignment(action.payload));
}
