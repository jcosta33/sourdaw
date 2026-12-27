import { type AppAction } from '#/utils/handlerContract';

import { AppActionAdmissionRefusedError, type AppActionConflictError } from '../../errors/AppActionExecutionError';
import { ACTION_LABELS } from '../actionLabels';
import { getProjectMutationAdmissionFailure } from '../getProjectMutationAdmissionFailure';
import { humanizeActionType } from '../humanizeActionType';

// Some handlers (such as extractGroove) put a kebab-case code in conflict reason for programmatic callers.
const MACHINE_CODE_REASON = /^[a-z0-9]+(?:-[a-z0-9]+)+$/u;

export type FormatMacroStepRefusalArgs = {
    readonly action: AppAction;
    readonly stepIndex: number;
    readonly totalSteps: number;
    readonly error: AppActionConflictError;
    readonly rollbackFailure: string | null;
};

export function formatMacroStepRefusal({
    action,
    stepIndex,
    totalSteps,
    error,
    rollbackFailure,
}: FormatMacroStepRefusalArgs): string {
    const stepLabel = ACTION_LABELS[action.type] ?? humanizeActionType(action.type);
    const stepPrefix = `Step ${stepIndex + 1} of ${totalSteps} (${stepLabel})`;
    const rawReason = error.reason?.trim();

    let base: string;
    if (rawReason && !MACHINE_CODE_REASON.test(rawReason)) {
        base = `${stepPrefix} failed: ${rawReason}`;
    } else if (error instanceof AppActionAdmissionRefusedError) {
        base = `${stepPrefix} failed: ${getProjectMutationAdmissionFailure() ?? "the project can't be changed right now"}`;
    } else {
        base = `${stepPrefix} conflicts with current project state`;
    }

    if (rollbackFailure !== null) {
        const cleanBase = base.replace(/\.$/u, '');
        return `${cleanBase}; could not roll back earlier steps (${rollbackFailure})`;
    }
    return base;
}
