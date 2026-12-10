import { type AppAction } from '#/utils/handlerContract';

import { ACTION_LABELS } from './actionLabels';
import { getProjectMutationAdmissionFailure } from './getProjectMutationAdmissionFailure';
import { humanizeActionType } from './humanizeActionType';

/**
 * The reason `executeAppAction` refused an action of `actionType`, worded for the person who triggered it.
 * `handlerReason` is the owning handler's own refusal reason, which names what the action cannot change.
 */
export function describeAppActionRefusal(actionType: AppAction['type'], handlerReason?: string): string {
    const admissionFailure = getProjectMutationAdmissionFailure();
    if (admissionFailure) {
        return admissionFailure;
    }
    const label = ACTION_LABELS[actionType] ?? humanizeActionType(actionType);
    if (handlerReason) {
        return `${label} was refused: ${handlerReason}.`;
    }
    return `${label} was refused because the project can't be changed right now.`;
}
