import { type AppAction } from '#/utils/handlerContract';

import { type GrooveTemplateState } from '../../models/GrooveTemplateState';

import { resolveGrooveTemplateRename } from './resolveGrooveTemplateRename';

export function projectRenameGrooveTemplate(
    state: GrooveTemplateState,
    action: Extract<AppAction, { type: 'renameGrooveTemplate' }>
): GrooveTemplateState {
    const resolved = resolveGrooveTemplateRename(action.payload, state);
    if (!resolved) {
        return state;
    }
    if (action.payload.expectedName !== undefined) {
        if (resolved.current.name !== action.payload.expectedName || resolved.nextName !== action.payload.name) {
            return state;
        }
    }
    if (resolved.current.name === resolved.nextName) {
        return state;
    }
    return {
        ...state,
        templates: state.templates.map((template) =>
            template.id === resolved.current.id ? { ...template, name: resolved.nextName } : template
        ),
    };
}
