import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { grooveTemplateStore } from '../../stores/grooveTemplateStore';
import { markGrooveTemplateProjectWrite } from '../../useCases/grooveTemplates/markGrooveTemplateProjectWrite';
import { renameGrooveTemplate } from '../../useCases/grooveTemplates/renameGrooveTemplate';
import { resolveGrooveTemplateRename } from '../../useCases/grooveTemplates/resolveGrooveTemplateRename';

import { findGrooveRenameConflict, resolveProjectedGrooveState } from './grooveConflictGuards';
import { isRenameGrooveTemplateSessionEntry } from './validateGrooveSessionEntries';

type RenameGrooveTemplateAction = Extract<AppAction, { type: 'renameGrooveTemplate' }>;

function findRenameConflict(action: RenameGrooveTemplateAction, context?: HandlerValidationContext): string | null {
    return findGrooveRenameConflict(action.payload, resolveProjectedGrooveState(context));
}

export const handleRenameGrooveTemplate = createHandler<'renameGrooveTemplate'>({
    validate: (action, context) => findRenameConflict(action, context) === null,
    validationRefusalReason: findRenameConflict,
    canReapplyAfterDivergence: (action) =>
        typeof action.payload.expectedName === 'string' && action.payload.expectedName.trim().length > 0,
    isNoop: (action) => {
        if (
            action.payload.expectedName !== undefined &&
            findGrooveRenameConflict(action.payload, grooveTemplateStore.value) !== null
        ) {
            return false;
        }
        const resolved = resolveGrooveTemplateRename(action.payload);
        return !resolved || resolved.current.name === resolved.nextName;
    },
    execute: (action) => {
        const conflict = findGrooveRenameConflict(action.payload, grooveTemplateStore.value);
        if (conflict !== null) {
            return { status: 'conflict', reason: conflict };
        }
        const resolved = resolveGrooveTemplateRename(action.payload);
        if (!resolved || resolved.current.name === resolved.nextName) {
            return { status: 'no-write' };
        }
        renameGrooveTemplate(action.payload);
        return {
            status: 'written',
            afterCommit: markGrooveTemplateProjectWrite,
            afterAmbiguousCommit: markGrooveTemplateProjectWrite,
        };
    },
    describe: (action, context) => {
        let resolved: ReturnType<typeof resolveGrooveTemplateRename>;
        if (context) {
            resolved = resolveGrooveTemplateRename(action.payload, resolveProjectedGrooveState(context));
        } else {
            resolved = resolveGrooveTemplateRename(action.payload);
        }
        let redoAction: RenameGrooveTemplateAction | undefined;
        if (resolved) {
            redoAction = {
                type: 'renameGrooveTemplate',
                payload: {
                    templateId: resolved.current.id,
                    name: resolved.nextName,
                    expectedName: resolved.current.name,
                },
            };
        }
        return {
            label: `Rename groove template to "${action.payload.name}"`,
            inverseAction: resolved
                ? {
                      type: 'restoreGrooveTemplateName',
                      payload: {
                          templateId: resolved.current.id,
                          name: resolved.current.name,
                          expectedName: resolved.nextName,
                      },
                  }
                : null,
            redoAction,
        };
    },
    canReportConflict: true,
    validateSessionEntry: isRenameGrooveTemplateSessionEntry,
    undoable: true,
});
