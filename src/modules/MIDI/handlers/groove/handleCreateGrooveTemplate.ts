import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { canonicalizeGrooveTemplateId } from '../../models/GrooveTemplate';
import { grooveTemplateStore } from '../../stores/grooveTemplateStore';
import { createGrooveTemplate } from '../../useCases/grooveTemplates/createGrooveTemplate';
import { getGrooveTemplate } from '../../useCases/grooveTemplates/getGrooveTemplate';
import { markGrooveTemplateProjectWrite } from '../../useCases/grooveTemplates/markGrooveTemplateProjectWrite';
import { prepareGrooveTemplateCreation } from '../../useCases/grooveTemplates/prepareGrooveTemplateCreation';

import { resolveProjectedGrooveState } from './grooveConflictGuards';

type CreateGrooveTemplateAction = Extract<AppAction, { type: 'createGrooveTemplate' }>;

function findCreateConflict(action: CreateGrooveTemplateAction, context?: HandlerValidationContext): string | null {
    const id = canonicalizeGrooveTemplateId(action.payload.id);
    if (!id) {
        return 'Groove template ID must be nonempty';
    }
    const state = resolveProjectedGrooveState(context);
    if (!state) {
        return null;
    }
    const existing = state.templates.find((candidate) => candidate.id === id);
    if (!existing) {
        return null;
    }
    const prepared = prepareGrooveTemplateCreation({ ...action.payload, id }, state);
    if (!valuesEqual(existing, prepared)) {
        return `Groove template identity conflict: ${id}`;
    }
    return null;
}

export const handleCreateGrooveTemplate = createHandler<'createGrooveTemplate'>({
    validate: (action, context) => findCreateConflict(action, context) === null,
    validationRefusalReason: findCreateConflict,
    execute: (action) => {
        const id = canonicalizeGrooveTemplateId(action.payload.id);
        if (!id) {
            throw new Error('Groove template ID must be nonempty');
        }
        const liveState = grooveTemplateStore.value;
        if (liveState) {
            const existing = getGrooveTemplate(id, liveState);
            if (existing) {
                const prepared = prepareGrooveTemplateCreation({ ...action.payload, id }, liveState);
                if (!valuesEqual(existing, prepared)) {
                    return { status: 'conflict', reason: `Groove template identity conflict: ${id}` };
                }
                return { status: 'no-write' };
            }
        }
        const result = createGrooveTemplate({ ...action.payload, id });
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
        const id = canonicalizeGrooveTemplateId(action.payload.id);
        if (!id) {
            throw new Error('Groove template ID must be nonempty');
        }
        const state = resolveProjectedGrooveState(context);
        const existing = state ? getGrooveTemplate(id, state) : getGrooveTemplate(id);
        if (existing) {
            return {
                label: `Create groove template "${action.payload.name}"`,
                inverseAction: null,
            };
        }
        const deletePayload: Extract<AppAction, { type: 'deleteGrooveTemplate' }>['payload'] = { templateId: id };
        if (state) {
            deletePayload.expectedTemplate = prepareGrooveTemplateCreation({ ...action.payload, id }, state);
        }
        return {
            label: `Create groove template "${action.payload.name}"`,
            inverseAction: { type: 'deleteGrooveTemplate', payload: deletePayload },
        };
    },
    canReportConflict: true,
    undoable: true,
});
