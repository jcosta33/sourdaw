import { type GrooveTemplateAssignment } from '../../models/GrooveTemplateState';

function grooveAssignmentSortKey(assignment: GrooveTemplateAssignment): string {
    return `${assignment.consumerType}:${assignment.consumerId}`;
}

export function sortGrooveAssignments(assignments: readonly GrooveTemplateAssignment[]): GrooveTemplateAssignment[] {
    return [...assignments].sort((left, right) => {
        const leftKey = grooveAssignmentSortKey(left);
        const rightKey = grooveAssignmentSortKey(right);
        if (leftKey < rightKey) {
            return -1;
        }
        if (leftKey > rightKey) {
            return 1;
        }
        return 0;
    });
}
