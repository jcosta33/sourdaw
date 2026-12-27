import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { grooveTemplateStore } from '../../stores/grooveTemplateStore';
import { markGrooveTemplateProjectWrite } from '../../useCases/grooveTemplates/markGrooveTemplateProjectWrite';
import { restoreGrooveTemplateName } from '../../useCases/grooveTemplates/restoreGrooveTemplateName';

import { findRestoreGrooveTemplateNameConflict, resolveProjectedGrooveState } from './grooveConflictGuards';

type RestoreGrooveTemplateNameAction = Extract<AppAction, { type: 'restoreGrooveTemplateName' }>;

function findConflict(action: RestoreGrooveTemplateNameAction, context?: HandlerValidationContext): string | null {
    return findRestoreGrooveTemplateNameConflict(action.payload, resolveProjectedGrooveState(context));
}

export const handleRestoreGrooveTemplateName = createHandler<'restoreGrooveTemplateName'>({
    validate: (action, context) => findConflict(action, context) === null,
    validationRefusalReason: findConflict,
    canReapplyAfterDivergence: (action) =>
        typeof action.payload.expectedName === 'string' && action.payload.expectedName.trim().length > 0,
    execute: (action) => {
        const conflict = findRestoreGrooveTemplateNameConflict(action.payload, grooveTemplateStore.value);
        if (conflict !== null) {
            return { status: 'conflict', reason: conflict };
        }
        const result = restoreGrooveTemplateName(action.payload);
        if (result.status === 'no-write') {
            return { status: 'no-write' };
        }
        return {
            status: 'written',
            afterCommit: markGrooveTemplateProjectWrite,
            afterAmbiguousCommit: markGrooveTemplateProjectWrite,
        };
    },
    describe: () => ({ label: 'Restore groove template name' }),
    canReportConflict: true,
    undoable: false,
});
