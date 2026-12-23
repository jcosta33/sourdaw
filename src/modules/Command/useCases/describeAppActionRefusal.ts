import { type AppAction } from '#/utils/handlerContract';

import { ACTION_LABELS } from './actionLabels';
import { getProjectMutationAdmissionFailure } from './getProjectMutationAdmissionFailure';
import { humanizeActionType } from './humanizeActionType';

// Some handlers (such as extractGroove) put a kebab-case code in conflict reason for programmatic callers.
const MACHINE_CODE_REASON = /^[a-z0-9]+(?:-[a-z0-9]+)+$/u;

/**
 * The reason `executeAppAction` refused an action of `actionType`, worded for the person who triggered it.
 * `reason` carries a handler conflict or protection reason when one was provided.
 */
export function describeAppActionRefusal(actionType: AppAction['type'], reason?: string): string {
    const admissionFailure = getProjectMutationAdmissionFailure();
    if (admissionFailure) {
        return admissionFailure;
    }
    const label = ACTION_LABELS[actionType] ?? humanizeActionType(actionType);
    const detail = reason?.trim();
    if (detail && !MACHINE_CODE_REASON.test(detail)) {
        return /[.!?]$/u.test(detail) ? `${label} was refused: ${detail}` : `${label} was refused: ${detail}.`;
    }
    return `${label} was refused because the project can't be changed right now.`;
}
