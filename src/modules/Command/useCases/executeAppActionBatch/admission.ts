import { logger } from '#/infra/logger/appLogger';

import { createHandlerConflictError } from '../../errors/AppActionExecutionError';
import { describeCommandConflict } from '../describeCommandConflict';
import { findSingletonBatchAction } from '../findSingletonBatchAction';
import { getProjectMutationAdmissionFailure } from '../getProjectMutationAdmissionFailure';
import { PROJECT_REPAIR_REQUIRED_MESSAGE } from '../isProjectMutationAllowed';
import { recordedHistoryExecutionContext } from '../recordedHistoryExecutionContext';
import { traceAppAction } from '../traceAppAction';

import { conflictedBatchResult } from './conflictResult';
import { AppActionBatchCancelledError, createExecutedBatchAction } from './contract';
import { type BatchDescribedActions } from './describedActions';

import type { ExecuteOptions, HandlerExecutionResult } from '#/utils/handlerContract';
import type { ExecuteAppActionBatchOptions, ExecuteAppActionBatchResult, PreparedBatchAction } from './contract';

function failureReason(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function singletonBatchRejection(preparedActions: readonly PreparedBatchAction[]): ExecuteAppActionBatchResult | null {
    const singletonAction = findSingletonBatchAction(preparedActions.map((prepared) => prepared.action));
    if (!singletonAction) {
        return null;
    }
    return {
        status: 'rejected',
        reason: `Action must execute as a singleton batch: ${singletonAction.type}`,
        actions: [],
    };
}

async function runtimeActionResult(input: {
    preparedActions: readonly PreparedBatchAction[];
    options: ExecuteAppActionBatchOptions | undefined;
    undoEntryIds: readonly string[] | undefined;
    describedActions: BatchDescribedActions;
}): Promise<ExecuteAppActionBatchResult | null> {
    const runtimeActions = input.preparedActions.filter((prepared) => prepared.handler.executionKind === 'runtime');
    if (runtimeActions.length > 0 && input.preparedActions.length !== 1) {
        return {
            status: 'rejected',
            reason: 'Runtime actions must execute as singleton batches',
            actions: [],
        };
    }
    const runtimeAction = runtimeActions[0];
    if (!runtimeAction) {
        return null;
    }
    if (
        runtimeAction.handler.validate &&
        !runtimeAction.handler.validate(runtimeAction.action, {
            actions: [runtimeAction.action],
            actionIndex: 0,
            signal: input.options?.signal,
        })
    ) {
        return {
            status: 'conflicted',
            reason: `Action conflicts with current project state: ${runtimeAction.action.type}`,
            actions: [],
        };
    }
    return executeRuntimeBatchAction({
        prepared: runtimeAction,
        options: input.options,
        undoEntryIds: input.undoEntryIds,
        describedActions: input.describedActions,
    });
}

function validatedBatchRejection(input: {
    preparedActions: readonly PreparedBatchAction[];
    options: ExecuteAppActionBatchOptions | undefined;
}): ExecuteAppActionBatchResult | null {
    const validationActions = input.preparedActions.map((prepared) => prepared.action);
    for (const [actionIndex, prepared] of input.preparedActions.entries()) {
        const validationContext = {
            actions: validationActions,
            actionIndex,
            signal: input.options?.signal,
            // Only the undo and redo replays pass the history identities of the steps they replay.
            replaysRecordedHistory: input.options?.undoEntryIds !== undefined,
        };
        if (prepared.handler.validate && !prepared.handler.validate(prepared.action, validationContext)) {
            return {
                status: 'conflicted',
                reason: describeCommandConflict(
                    prepared.action.type,
                    prepared.handler.validationRefusalReason?.(prepared.action, validationContext)
                ),
                actions: [],
            };
        }
    }
    return null;
}

export async function admitPreparedBatchActions(input: {
    preparedActions: readonly PreparedBatchAction[];
    options: ExecuteAppActionBatchOptions | undefined;
    undoEntryIds: readonly string[] | undefined;
    describedActions: BatchDescribedActions;
}): Promise<{ kind: 'result'; result: ExecuteAppActionBatchResult } | { kind: 'ready' }> {
    const singletonRejection = singletonBatchRejection(input.preparedActions);
    if (singletonRejection) {
        return { kind: 'result', result: singletonRejection };
    }
    const runtimeResult = await runtimeActionResult(input);
    if (runtimeResult) {
        return { kind: 'result', result: runtimeResult };
    }
    if (getProjectMutationAdmissionFailure()) {
        return {
            kind: 'result',
            result: {
                status: 'conflicted',
                reason: PROJECT_REPAIR_REQUIRED_MESSAGE,
                actions: [],
            },
        };
    }
    const validationRejection = validatedBatchRejection(input);
    if (validationRejection) {
        return { kind: 'result', result: validationRejection };
    }
    for (const prepared of input.preparedActions) {
        traceAppAction(prepared.action.type, input.options?.source ?? 'manual');
    }
    return { kind: 'ready' };
}

function runtimeFailureResult(error: unknown): ExecuteAppActionBatchResult {
    if (error instanceof AppActionBatchCancelledError) {
        return { status: 'cancelled', reason: error.message, actions: [] };
    }
    logger.error(new Error('Runtime action handler failed', { cause: error }));
    return { status: 'failed', reason: failureReason(error), actions: [] };
}

function runtimePreflightFailure(input: {
    prepared: PreparedBatchAction;
    options: ExecuteAppActionBatchOptions | undefined;
    undoEntryIds: readonly string[] | undefined;
}): ExecuteAppActionBatchResult | null {
    assertExecutionAuthorized(input.options?.shouldExecute);
    if (input.prepared.handler.isNoop?.(input.prepared.action, recordedHistoryExecutionContext(input.undoEntryIds))) {
        return { status: 'no-op', actions: [] };
    }
    const approvalFailure = input.options?.authorizeFirstHandler?.() ?? null;
    if (approvalFailure) {
        return { status: 'rejected', reason: approvalFailure, actions: [] };
    }
    return null;
}

async function finishRuntimeBatchAction(
    prepared: PreparedBatchAction,
    result: HandlerExecutionResult | void
): Promise<ExecuteAppActionBatchResult> {
    result?.commitValidation?.release();
    if (result?.status === 'no-write') {
        return { status: 'no-op', actions: [] };
    }
    if (result?.status === 'conflict') {
        const reason = `Action conflicts with current project state: ${prepared.action.type}`;
        return conflictedBatchResult(
            createHandlerConflictError(prepared.action.type, { ...result, blocked: false }),
            reason
        );
    }
    const actions = [createExecutedBatchAction(prepared)];
    if (!result?.afterRuntimeExecution) {
        return { status: 'executed', actions };
    }
    try {
        await result.afterRuntimeExecution();
        return { status: 'executed', actions };
    } catch (effectError) {
        const warning = `${prepared.action.type} follow-up effect failed: ${failureReason(effectError)}`;
        return {
            status: 'executed-with-warning',
            actions,
            warning,
            warningDetails: [{ kind: 'external-effect', message: warning, commandId: prepared.envelope.commandId }],
        };
    }
}

async function executeRuntimeBatchAction(input: {
    prepared: PreparedBatchAction;
    options: ExecuteAppActionBatchOptions | undefined;
    undoEntryIds: readonly string[] | undefined;
    describedActions: BatchDescribedActions;
}): Promise<ExecuteAppActionBatchResult> {
    try {
        const preflightFailure = runtimePreflightFailure(input);
        if (preflightFailure) {
            return preflightFailure;
        }
        traceAppAction(input.prepared.action.type, input.options?.source ?? 'manual');
        input.describedActions.markAttempted(input.prepared.describedAction);
        const result: HandlerExecutionResult | void = await input.prepared.handler.execute(input.prepared.action, {
            actions: [input.prepared.action],
            actionIndex: 0,
            signal: input.options?.signal,
            onDeferredEffectAttempt: input.options?.onDeferredEffectAttempt,
            workOwner: input.options?.workOwner,
        });
        return await finishRuntimeBatchAction(input.prepared, result);
    } catch (error) {
        return runtimeFailureResult(error);
    }
}

function assertExecutionAuthorized(shouldExecute: ExecuteOptions['shouldExecute'] | undefined): void {
    if (shouldExecute && !shouldExecute()) {
        throw new AppActionBatchCancelledError();
    }
}
