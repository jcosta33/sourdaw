import { trackStore } from '#/modules/Arrangement/stores';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { type GrooveConsumerType, type GrooveTemplateState } from '../../models/GrooveTemplateState';
import { grooveTemplateStore } from '../../stores/grooveTemplateStore';
import { canonicalizeGrooveTemplateAssignment } from '../../useCases/grooveTemplates/canonicalizeGrooveTemplateAssignment';
import { getGrooveAssignment } from '../../useCases/grooveTemplates/getGrooveAssignment';
import { getGrooveTemplate } from '../../useCases/grooveTemplates/getGrooveTemplate';
import { projectGrooveTemplateState } from '../../useCases/grooveTemplates/projectGrooveTemplateState';
import { resolveGrooveTemplateRename } from '../../useCases/grooveTemplates/resolveGrooveTemplateRename';

export function resolveProjectedGrooveState(context?: HandlerValidationContext): GrooveTemplateState | null {
    const liveState = grooveTemplateStore.value;
    if (!liveState) {
        return null;
    }
    if (!context) {
        return liveState;
    }
    return projectGrooveTemplateState(liveState, context.actions.slice(0, context.actionIndex));
}

export function findRestoreDeletedGrooveTemplateConflict(
    payload: Extract<AppAction, { type: 'restoreDeletedGrooveTemplate' }>['payload'],
    state: GrooveTemplateState | null
): string | null {
    if (!state) {
        return 'Cannot restore groove template: state is unavailable';
    }
    const existingTemplate = state.templates.find((template) => template.id === payload.template.id);
    if (existingTemplate && !valuesEqual(existingTemplate, payload.template)) {
        return `Cannot restore groove template "${payload.template.id}": identity was recreated with different content`;
    }
    return null;
}

export function findRestoreGrooveTemplateNameConflict(
    payload: Extract<AppAction, { type: 'restoreGrooveTemplateName' }>['payload'],
    state: GrooveTemplateState | null
): string | null {
    if (!state) {
        return 'The groove pool is unavailable';
    }
    const current = state.templates.find((template) => template.id === payload.templateId);
    if (!current || current.name !== payload.expectedName) {
        return 'Cannot restore groove template name: current value diverged from the action result';
    }
    if (current.name === payload.name) {
        return null;
    }
    const resolved = resolveGrooveTemplateRename({ templateId: payload.templateId, name: payload.name }, state);
    if (!resolved || resolved.nextName !== payload.name) {
        return 'Cannot restore groove template name: target name is unavailable';
    }
    return null;
}

export function findGrooveRenameConflict(
    payload: Extract<AppAction, { type: 'renameGrooveTemplate' }>['payload'],
    state: GrooveTemplateState | null
): string | null {
    if (payload.expectedName === undefined) {
        return null;
    }
    if (!state) {
        return 'The groove pool is unavailable';
    }
    const resolved = resolveGrooveTemplateRename(payload, state);
    if (!resolved || resolved.current.name !== payload.expectedName) {
        return `Cannot rename groove template "${payload.templateId}": current value diverged from expected name`;
    }
    if (resolved.nextName !== payload.name) {
        return `Cannot rename groove template "${payload.templateId}": target name "${payload.name}" is unavailable`;
    }
    return null;
}

export function findProtectedClipGrooveConflict(consumerType: GrooveConsumerType, consumerId: string): string | null {
    if (consumerType !== 'clip') {
        return null;
    }
    for (const track of trackStore.value?.tracks ?? []) {
        const clip = track.clips.find((candidate) => candidate.id === consumerId);
        if (!clip) {
            continue;
        }
        if (track.kind !== 'midi' || clip.type !== 'midi') {
            return `Clip "${consumerId}" is not a MIDI clip`;
        }
        if (clip.locked === true) {
            return `Clip "${consumerId}" is locked`;
        }
        if (track.frozen === true) {
            return `Clip "${consumerId}" is on a frozen track`;
        }
        return null;
    }
    return null;
}

export function findExpectedAssignmentConflict(
    input: {
        consumerType: GrooveConsumerType;
        consumerId: string;
        templateId: string;
        amount: number;
        expectedAssignment?: Extract<AppAction, { type: 'assignGrooveTemplate' }>['payload']['expectedAssignment'];
    },
    state: GrooveTemplateState | null
): string | null {
    if (input.expectedAssignment === undefined) {
        return null;
    }
    const protectedClipConflict = findProtectedClipGrooveConflict(input.consumerType, input.consumerId);
    if (protectedClipConflict !== null) {
        return protectedClipConflict;
    }
    if (!state) {
        return 'The groove pool is unavailable';
    }
    const canonical = canonicalizeGrooveTemplateAssignment(input);
    const current = getGrooveAssignment(input, state) ?? null;
    if (!valuesEqual(current, input.expectedAssignment)) {
        return `The groove assignment of ${input.consumerType} "${input.consumerId}" diverged from the expected value`;
    }
    if (!canonical || !getGrooveTemplate(canonical.templateId, state)) {
        return `Groove template "${input.templateId}" is not in the groove pool`;
    }
    return null;
}
