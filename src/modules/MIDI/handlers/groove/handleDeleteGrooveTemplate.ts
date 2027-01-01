import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { isGrooveTemplate } from '../../models/GrooveTemplate';
import { isGrooveTemplateAssignment } from '../../models/GrooveTemplateState';
import { grooveTemplateStore } from '../../stores/grooveTemplateStore';
import { deleteGrooveTemplate } from '../../useCases/grooveTemplates/deleteGrooveTemplate';
import { markGrooveTemplateProjectWrite } from '../../useCases/grooveTemplates/markGrooveTemplateProjectWrite';
import { projectGrooveTemplateState } from '../../useCases/grooveTemplates/projectGrooveTemplateState';
import { snapshotGrooveTemplateDeletion } from '../../useCases/grooveTemplates/snapshotGrooveTemplateDeletion';
import { sortGrooveAssignments } from '../../useCases/grooveTemplates/sortGrooveAssignments';

import { resolveProjectedGrooveState } from './grooveConflictGuards';

type DeleteGrooveTemplatePayload = Extract<AppAction, { type: 'deleteGrooveTemplate' }>['payload'];

/**
 * Why a guarded delete (the inverse of an extraction) must not run, or null when it may. Deleting a
 * template resets every assignment to straight, so undoing an extraction that a later assignment
 * uses would silently undo that later edit too; a template renamed or replaced since is no longer
 * the one the extraction created.
 */
function findGuardedDeleteConflict(
    payload: DeleteGrooveTemplatePayload,
    state = grooveTemplateStore.value
): string | null {
    if (payload.expectedTemplate === undefined) {
        return null;
    }
    // A template already gone leaves the extraction undone, so there is nothing to refuse.
    const snapshot = snapshotGrooveTemplateDeletion(payload.templateId, state);
    if (snapshot === null) {
        return null;
    }
    if (!valuesEqual(snapshot.template, payload.expectedTemplate)) {
        return `Groove template "${payload.templateId}" changed after it was extracted`;
    }
    if (payload.expectedAssignments !== undefined) {
        const currentAssignments = sortGrooveAssignments(snapshot.assignments.map((entry) => entry.assignment));
        const expectedAssignments = sortGrooveAssignments(payload.expectedAssignments);
        if (!valuesEqual(currentAssignments, expectedAssignments)) {
            return `Groove template "${payload.templateId}" assignments changed after it was deleted`;
        }
        return null;
    }
    if (snapshot.assignments.length > 0) {
        return `Groove template "${payload.templateId}" is assigned to ${String(snapshot.assignments.length)} consumer(s) since it was extracted`;
    }
    return null;
}

/** The guarded-delete conflict against the groove pool as the earlier actions of its batch leave it. */
function findBatchDeleteConflict(
    action: Extract<AppAction, { type: 'deleteGrooveTemplate' }>,
    context?: HandlerValidationContext
): string | null {
    const liveState = grooveTemplateStore.value;
    if (!liveState) {
        return null;
    }
    let state = liveState;
    if (context) {
        state = projectGrooveTemplateState(liveState, context.actions.slice(0, context.actionIndex));
    }
    return findGuardedDeleteConflict(action.payload, state);
}

export const handleDeleteGrooveTemplate = createHandler<'deleteGrooveTemplate'>({
    validate: (action, context) => findBatchDeleteConflict(action, context) === null,
    validationRefusalReason: findBatchDeleteConflict,
    // Only the guarded delete (an extraction's undo or a delete's redo) states the template it expects to remove.
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedTemplate !== undefined &&
        isGrooveTemplate(action.payload.expectedTemplate) &&
        action.payload.expectedTemplate.id === action.payload.templateId &&
        (action.payload.expectedAssignments === undefined ||
            (Array.isArray(action.payload.expectedAssignments) &&
                action.payload.expectedAssignments.every(isGrooveTemplateAssignment))),
    isNoop: (action) => snapshotGrooveTemplateDeletion(action.payload.templateId) === null,
    execute: (action) => {
        const conflict = findGuardedDeleteConflict(action.payload);
        if (conflict !== null) {
            return { status: 'conflict', reason: conflict };
        }
        const snapshot = deleteGrooveTemplate(action.payload.templateId);
        if (!snapshot) {
            return { status: 'no-write' };
        }
        return {
            status: 'written',
            afterCommit: markGrooveTemplateProjectWrite,
            afterAmbiguousCommit: markGrooveTemplateProjectWrite,
        };
    },
    describe: (action, context) => {
        const snapshot = snapshotGrooveTemplateDeletion(
            action.payload.templateId,
            resolveProjectedGrooveState(context)
        );
        if (!snapshot) {
            return { label: 'Delete groove template', inverseAction: null };
        }
        return {
            label: 'Delete groove template',
            inverseAction: { type: 'restoreDeletedGrooveTemplate', payload: snapshot },
            redoAction: {
                type: 'deleteGrooveTemplate',
                payload: {
                    templateId: action.payload.templateId,
                    expectedTemplate: structuredClone(snapshot.template),
                    expectedAssignments: snapshot.assignments.map((entry) => structuredClone(entry.assignment)),
                },
            },
        };
    },
    canReportConflict: true,
    undoable: true,
});
