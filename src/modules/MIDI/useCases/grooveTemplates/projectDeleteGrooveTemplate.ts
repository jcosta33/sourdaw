import { type AppAction } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { STRAIGHT_GROOVE_TEMPLATE_ID } from '../../models/GrooveTemplate';
import { type GrooveTemplateAssignment, type GrooveTemplateState } from '../../models/GrooveTemplateState';

import { sortGrooveAssignments } from './sortGrooveAssignments';

function resetAssignmentOfDeletedTemplate(
    assignment: GrooveTemplateAssignment,
    deletedTemplateId: string
): GrooveTemplateAssignment {
    if (assignment.templateId !== deletedTemplateId) {
        return assignment;
    }
    return { ...assignment, templateId: STRAIGHT_GROOVE_TEMPLATE_ID };
}

export function projectDeleteGrooveTemplate(
    state: GrooveTemplateState,
    action: Extract<AppAction, { type: 'deleteGrooveTemplate' }>
): GrooveTemplateState {
    const { templateId, expectedTemplate, expectedAssignments } = action.payload;
    const template = state.templates.find((candidate) => candidate.id === templateId);
    if (!template || templateId === STRAIGHT_GROOVE_TEMPLATE_ID || template.provenance.type === 'builtin') {
        return state;
    }
    if (expectedTemplate !== undefined) {
        if (!valuesEqual(template, expectedTemplate)) {
            return state;
        }
        const currentAssignments = state.assignments.filter((assignment) => assignment.templateId === templateId);
        if (expectedAssignments !== undefined) {
            if (!valuesEqual(sortGrooveAssignments(currentAssignments), sortGrooveAssignments(expectedAssignments))) {
                return state;
            }
        } else if (currentAssignments.length > 0) {
            return state;
        }
    }
    return {
        templates: state.templates.filter((candidate) => candidate.id !== templateId),
        assignments: state.assignments.map((assignment) => resetAssignmentOfDeletedTemplate(assignment, templateId)),
    };
}
