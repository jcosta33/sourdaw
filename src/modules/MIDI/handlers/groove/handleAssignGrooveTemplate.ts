import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { isGrooveTemplateAssignment } from '../../models/GrooveTemplateState';
import { grooveTemplateStore } from '../../stores/grooveTemplateStore';
import { assignGrooveTemplate } from '../../useCases/grooveTemplates/assignGrooveTemplate';
import { canonicalizeGrooveTemplateAssignment } from '../../useCases/grooveTemplates/canonicalizeGrooveTemplateAssignment';
import { getGrooveAssignment } from '../../useCases/grooveTemplates/getGrooveAssignment';
import { markGrooveTemplateProjectWrite } from '../../useCases/grooveTemplates/markGrooveTemplateProjectWrite';

import { findExpectedAssignmentConflict, resolveProjectedGrooveState } from './grooveConflictGuards';

type AssignGrooveTemplateAction = Extract<AppAction, { type: 'assignGrooveTemplate' }>;

function findAssignConflict(action: AssignGrooveTemplateAction, context?: HandlerValidationContext): string | null {
    return findExpectedAssignmentConflict(action.payload, resolveProjectedGrooveState(context));
}

export const handleAssignGrooveTemplate = createHandler<'assignGrooveTemplate'>({
    validate: (action, context) => findAssignConflict(action, context) === null,
    validationRefusalReason: findAssignConflict,
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedAssignment === null || isGrooveTemplateAssignment(action.payload.expectedAssignment),
    isNoop: (action) => {
        if (
            action.payload.expectedAssignment !== undefined &&
            findExpectedAssignmentConflict(action.payload, grooveTemplateStore.value) !== null
        ) {
            return false;
        }
        const expected = canonicalizeGrooveTemplateAssignment(action.payload);
        const current = getGrooveAssignment(action.payload);
        return (
            expected !== null &&
            current?.consumerType === expected.consumerType &&
            current.consumerId === expected.consumerId &&
            current.templateId === expected.templateId &&
            current.amount === expected.amount
        );
    },
    execute: (action) => {
        const conflict = findExpectedAssignmentConflict(action.payload, grooveTemplateStore.value);
        if (conflict !== null) {
            return { status: 'conflict', reason: conflict };
        }
        const result = assignGrooveTemplate(action.payload);
        if (!result.ok) {
            throw new Error(`Groove assignment rejected: ${result.error.code}`);
        }
        if (result.status === 'no-write') {
            return { status: 'no-write' };
        }
        return {
            status: 'written',
            afterCommit: markGrooveTemplateProjectWrite,
            afterAmbiguousCommit: markGrooveTemplateProjectWrite,
        };
    },
    describe: (action, context) => {
        const expectedAssignment = canonicalizeGrooveTemplateAssignment(action.payload);
        const projected = context ? resolveProjectedGrooveState(context) : null;
        const priorAssignment =
            (projected ? getGrooveAssignment(action.payload, projected) : getGrooveAssignment(action.payload)) ?? null;
        let redoAction: AssignGrooveTemplateAction | undefined;
        if (expectedAssignment) {
            redoAction = {
                type: 'assignGrooveTemplate',
                payload: {
                    ...expectedAssignment,
                    expectedAssignment: priorAssignment,
                },
            };
        }
        return {
            label: 'Assign groove template',
            inverseAction: expectedAssignment
                ? {
                      type: 'restoreGrooveAssignment',
                      payload: {
                          consumerType: action.payload.consumerType,
                          consumerId: action.payload.consumerId,
                          assignment: priorAssignment,
                          expectedAssignment,
                      },
                  }
                : null,
            redoAction,
        };
    },
    canReportConflict: true,
    undoable: true,
});
