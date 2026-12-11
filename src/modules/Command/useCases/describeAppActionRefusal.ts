import { type AppAction } from '#/utils/handlerContract';

import { ACTION_LABELS } from './actionLabels';
import { getProjectMutationAdmissionFailure } from './getProjectMutationAdmissionFailure';
import { humanizeActionType } from './humanizeActionType';

/**
 * The reason `executeAppAction` refused an action of `actionType`, worded for the person who triggered it.
 * `protectionReason` names the locked clip or frozen track the action cannot write.
 */
export function describeAppActionRefusal(actionType: AppAction['type'], protectionReason?: string): string {
    const admissionFailure = getProjectMutationAdmissionFailure();
    if (admissionFailure) {
        return admissionFailure;
    }
    const label = ACTION_LABELS[actionType] ?? humanizeActionType(actionType);
    if (protectionReason) {
        return `${label} was refused: ${protectionReason}.`;
    }
    return `${label} was refused because the project can't be changed right now.`;
}
