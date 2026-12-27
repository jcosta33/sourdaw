import { type AppAction } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    AppActionAdmissionRefusedError,
    AppActionBlockedError,
    AppActionConflictError,
} from '../errors/AppActionExecutionError';

import { describeAppActionRefusal } from './describeAppActionRefusal';
import { executeAppActionBatch } from './executeAppActionBatch';
import { generateGroupId } from './generateGroupId';

type ExecuteUserAppActionBatchOptions = Parameters<typeof executeAppActionBatch>[1];

function notifyBatchConflict(
    actionType: AppAction['type'] | undefined,
    reason: string | undefined,
    blocked: boolean
): void {
    if (!actionType) {
        notifyUser(reason?.trim() || "Action was refused because the project can't be changed right now.", 'warning');
        return;
    }
    if (blocked) {
        if ((actionType === 'setTempo' || actionType === 'editTempoMap') && reason) {
            notifyUser(reason, 'warning');
            return;
        }
        notifyUser(describeAppActionRefusal(actionType), 'warning');
        return;
    }
    notifyUser(describeAppActionRefusal(actionType, reason), 'warning');
}

type ExecuteAppActionBatchResult = Awaited<ReturnType<typeof executeAppActionBatch>>;

function handleBatchResult(
    primaryActionType: AppAction['type'] | undefined,
    result: ExecuteAppActionBatchResult
): void {
    if (result.status === 'conflicted') {
        if (result.reported === true) {
            return;
        }
        notifyBatchConflict(primaryActionType, result.reason, result.blocked === true);
        return;
    }
    if (result.status === 'rejected') {
        notifyBatchConflict(primaryActionType, result.reason, false);
        return;
    }
    if (result.status === 'failed' || result.status === 'ambiguous') {
        throw new Error(result.reason || `Batch action ${result.status}`);
    }
}

function handleBatchError(primaryActionType: AppAction['type'] | undefined, error: unknown): void {
    if (!(error instanceof AppActionConflictError)) {
        throw error;
    }
    if (error.reported) {
        return;
    }
    if (error instanceof AppActionBlockedError) {
        notifyBatchConflict(primaryActionType, error.reason, true);
        return;
    }
    if (error instanceof AppActionAdmissionRefusedError) {
        notifyBatchConflict(primaryActionType, undefined, false);
        return;
    }
    notifyBatchConflict(primaryActionType, error.reason, false);
}

/**
 * Dispatch entry point for atomic multi-action batches triggered by a person from the UI.
 *
 * Mirrors `executeUserAppAction`: turns admission refusals and handler conflicts
 * (whether returned as a `conflicted`/`rejected` batch result or thrown as `AppActionConflictError`)
 * into a warning notification and resolves, while propagating unexpected/ambiguous failures unchanged.
 */
export async function executeUserAppActionBatch(
    actions: readonly AppAction[],
    options?: ExecuteUserAppActionBatchOptions
): Promise<void> {
    const primaryActionType = actions[0]?.type;
    let batchOptions = options;
    if (actions.length > 1 && options?.groupId === undefined) {
        batchOptions = { ...options, groupId: generateGroupId(options?.groupLabel ?? 'User action batch').groupId };
    }
    try {
        const result = await executeAppActionBatch(actions, batchOptions);
        handleBatchResult(primaryActionType, result);
    } catch (error) {
        handleBatchError(primaryActionType, error);
    }
}
