import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { isGrooveTemplate } from '../../models/GrooveTemplate';
import { grooveTemplateStore } from '../../stores/grooveTemplateStore';
import { markGrooveTemplateProjectWrite } from '../../useCases/grooveTemplates/markGrooveTemplateProjectWrite';
import { restoreDeletedGrooveTemplate } from '../../useCases/grooveTemplates/restoreDeletedGrooveTemplate';

import { findRestoreDeletedGrooveTemplateConflict, resolveProjectedGrooveState } from './grooveConflictGuards';

type RestoreDeletedGrooveTemplateAction = Extract<AppAction, { type: 'restoreDeletedGrooveTemplate' }>;

function findConflict(action: RestoreDeletedGrooveTemplateAction, context?: HandlerValidationContext): string | null {
    return findRestoreDeletedGrooveTemplateConflict(action.payload, resolveProjectedGrooveState(context));
}

export const handleRestoreDeletedGrooveTemplate = createHandler<'restoreDeletedGrooveTemplate'>({
    validate: (action, context) => findConflict(action, context) === null,
    validationRefusalReason: findConflict,
    canReapplyAfterDivergence: (action) => isGrooveTemplate(action.payload.template),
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
