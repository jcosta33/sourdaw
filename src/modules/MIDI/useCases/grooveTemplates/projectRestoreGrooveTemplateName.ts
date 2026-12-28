import { type AppAction } from '#/utils/handlerContract';

import { type GrooveTemplateState } from '../../models/GrooveTemplateState';

import { resolveGrooveTemplateRename } from './resolveGrooveTemplateRename';

export function projectRestoreGrooveTemplateName(
    state: GrooveTemplateState,
    action: Extract<AppAction, { type: 'restoreGrooveTemplateName' }>
): GrooveTemplateState {
    const { templateId, name, expectedName } = action.payload;
    const current = state.templates.find((template) => template.id === templateId);
    if (!current || current.name !== expectedName) {
        return state;
    }
    if (current.name === name) {
        return state;
    }
    const resolved = resolveGrooveTemplateRename({ templateId, name }, state);
    if (!resolved || resolved.nextName !== name) {
        return state;
    }
    return {
        ...state,
        templates: state.templates.map((template) => (template.id === templateId ? { ...template, name } : template)),
    };
}
