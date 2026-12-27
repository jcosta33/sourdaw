import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { isGrooveTemplate } from '../../models/GrooveTemplate';
import { isGrooveTemplateAssignment } from '../../models/GrooveTemplateState';
import { grooveTemplateStore } from '../../stores/grooveTemplateStore';
import { markGrooveTemplateProjectWrite } from '../../useCases/grooveTemplates/markGrooveTemplateProjectWrite';
import { restoreDeletedGrooveTemplate } from '../../useCases/grooveTemplates/restoreDeletedGrooveTemplate';

import { findRestoreDeletedGrooveTemplateConflict, resolveProjectedGrooveState } from './grooveConflictGuards';

type RestoreDeletedGrooveTemplateAction = Extract<AppAction, { type: 'restoreDeletedGrooveTemplate' }>;

function findConflict(action: RestoreDeletedGrooveTemplateAction, context?: HandlerValidationContext): string | null {
    return findRestoreDeletedGrooveTemplateConflict(action.payload, resolveProjectedGrooveState(context));
}

function isValidPriorAssignmentEntry(prior: unknown, templateId: string): boolean {
    if (prior === null || typeof prior !== 'object') {
        return false;
    }
    const candidate = prior as { index?: unknown; assignment?: unknown };
    return (
        Number.isInteger(candidate.index) &&
        isGrooveTemplateAssignment(candidate.assignment) &&
        candidate.assignment.templateId === templateId
    );
}

function isValidDeletedGrooveTemplateSnapshot(payload: RestoreDeletedGrooveTemplateAction['payload']): boolean {
    return (
        isGrooveTemplate(payload.template) &&
        Number.isInteger(payload.templateIndex) &&
        Array.isArray(payload.assignments) &&
        payload.assignments.every((prior) => isValidPriorAssignmentEntry(prior, payload.template.id))
    );
}

export const handleRestoreDeletedGrooveTemplate = createHandler<'restoreDeletedGrooveTemplate'>({
    validate: (action, context) => findConflict(action, context) === null,
    validationRefusalReason: findConflict,
    canReapplyAfterDivergence: (action) => isValidDeletedGrooveTemplateSnapshot(action.payload),
    execute: (action) => {
        const conflict = findRestoreDeletedGrooveTemplateConflict(action.payload, grooveTemplateStore.value);
        if (conflict !== null) {
            return { status: 'conflict', reason: conflict };
        }
        const result = restoreDeletedGrooveTemplate(action.payload);
        if (result.status === 'no-write') {
            return { status: 'no-write' };
        }
        return {
            status: 'written',
            afterCommit: markGrooveTemplateProjectWrite,
            afterAmbiguousCommit: markGrooveTemplateProjectWrite,
        };
    },
    describe: () => ({ label: 'Restore groove template' }),
    canReportConflict: true,
    undoable: false,
});
