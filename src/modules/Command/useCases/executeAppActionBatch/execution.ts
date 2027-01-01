import {
    AutomergeStorageTransactionValidationError,
    AutomergeStorageWriteConflictError,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';

import { AppActionConflictError, createHandlerConflictError } from '../../errors/AppActionExecutionError';
import { appendAbortFailures } from '../appendAbortFailures';
import { commitRedoInverseCapture } from '../commitRedoInverseCapture';
import { getProjectMutationAdmissionFailure } from '../getProjectMutationAdmissionFailure';
import { recordedHistoryExecutionContext } from '../recordedHistoryExecutionContext';
import { registerHandlerCommitValidation } from '../registerHandlerCommitValidation';

import { commitExecutedBatch } from './commit';
import { conflictedBatchResult } from './conflictResult';
import { AppActionBatchApprovalError, AppActionBatchCancelledError, createExecutedBatchAction } from './contract';
import { recoverAttemptedBatchEffects } from './recovery';

import type {
    AppAction,
    ExecuteOptions,
    HandlerExecutionResult,
    HandlerValidationContext,
} from '#/utils/handlerContract';
import type { productionBriefAdmissionPort } from '../productionBriefAdmissionPort';
import type {
    AutomergeStorageTransactionScope,
    BatchLogger,
    BatchPostconditions,
    BatchStorageValue,
    ExecuteAppActionBatchOptions,
    ExecuteAppActionBatchResult,
    PreparedBatchAction,
    ReadyCommandBatchValidation,
    ReturnedBatchStorageTransaction,
} from './contract';

function failureReason(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function assertBatchApproval(input: {
    approvalConsumed: boolean;
    options: ExecuteAppActionBatchOptions | undefined;
}): boolean {
    if (input.approvalConsumed) {
        return true;
    }
    const approvalFailure = input.options?.authorizeFirstHandler?.() ?? null;
    if (approvalFailure) {
        throw new AppActionBatchApprovalError(approvalFailure);
    }
    return true;
}

async function executePreparedActionHandler(input: {
    prepared: PreparedBatchAction;
    scope: AutomergeStorageTransactionScope;
    preparedActions: readonly PreparedBatchAction[];
    actionIndex: number;
    options: ExecuteAppActionBatchOptions | undefined;
    undoEntryIds: readonly string[] | undefined;
    deviceParameterRuntimeAuthority: HandlerValidationContext['deviceParameterRuntimeAuthority'];
}): Promise<HandlerExecutionResult | void> {
    return input.scope(() => {
        const context = {
            ...recordedHistoryExecutionContext(input.undoEntryIds?.[input.actionIndex], input.prepared.recordedRedo),
            actions: input.preparedActions.map((candidate) => candidate.action),
            actionIndex: input.actionIndex,
            undoEntryId: input.undoEntryIds?.[input.actionIndex] ?? input.prepared.envelope.commandId,
            rebindDeviceHistory: input.prepared.rebindDeviceHistory,
            signal: input.options?.signal,
            onDeferredEffectAttempt: input.options?.onDeferredEffectAttempt,
            workOwner: input.options?.workOwner,
        };
        if (input.deviceParameterRuntimeAuthority) {
            return input.prepared.handler.execute(input.prepared.action, {
                ...context,
                deviceParameterRuntimeAuthority: input.deviceParameterRuntimeAuthority,
            });
        }
        return input.prepared.handler.execute(input.prepared.action, context);
    });
}

function applyPreparedHandlerResult(input: {
    prepared: PreparedBatchAction;
    result: HandlerExecutionResult | void;
    attemptedActions: PreparedBatchAction[];
}): void {
    const { prepared, result } = input;
    if (!result) {
        prepared.commitValidation = null;
        prepared.afterCommit = null;
        prepared.afterAmbiguousCommit = null;
        prepared.postCommitEffect = null;
        return;
    }
    prepared.commitValidation = result.commitValidation ?? null;
    if (result.status === 'no-write' || result.status === 'conflict') {
        input.attemptedActions.pop();
        throw createHandlerConflictError(prepared.action.type, result);
    }
    prepared.afterCommit = result.afterCommit ?? null;
    prepared.afterAmbiguousCommit = result.afterAmbiguousCommit ?? null;
    prepared.postCommitEffect = result.postCommitEffect ?? null;
}

function prepareBatchAbort(input: {
    prepared: PreparedBatchAction;
    authority: HandlerValidationContext['deviceParameterRuntimeAuthority'];
    preparedActions: readonly PreparedBatchAction[];
    actionIndex: number;
    replayContext: ReturnType<typeof recordedHistoryExecutionContext>;
}) {
    const { prepared, authority, preparedActions, actionIndex, replayContext } = input;
    const context = {
        ...replayContext,
        actions: preparedActions.map((candidate) => candidate.action),
        actionIndex,
    };
    if (authority) {
        const abortContext = { ...context, deviceParameterRuntimeAuthority: authority };
        return prepared.handler.prepareAbort?.(prepared.action, abortContext) ?? null;
    }
    return prepared.handler.prepareAbort?.(prepared.action, context) ?? null;
}

async function executePreparedBatch(input: {
    preparedActions: readonly PreparedBatchAction[];
    scope: AutomergeStorageTransactionScope;
    attemptedActions: PreparedBatchAction[];
    options: ExecuteAppActionBatchOptions | undefined;
    undoEntryIds: readonly string[] | undefined;
}): Promise<PreparedBatchAction[]> {
    const executedActions: PreparedBatchAction[] = [];
    let approvalConsumed = false;
    try {
        for (const [actionIndex, prepared] of input.preparedActions.entries()) {
            assertExecutionAuthorized(input.options?.shouldExecute);
            const replayContext = recordedHistoryExecutionContext(
                input.undoEntryIds?.[actionIndex],
                prepared.recordedRedo
            );
            if (prepared.handler.isNoop?.(prepared.action, replayContext)) {
                continue;
            }
            approvalConsumed = assertBatchApproval({ approvalConsumed, options: input.options });
            const deviceParameterRuntimeAuthority = input.options?.deviceParameterRuntimeAuthority?.(prepared.action);
            prepared.afterAbort = prepareBatchAbort({
                prepared,
                authority: deviceParameterRuntimeAuthority,
                preparedActions: input.preparedActions,
                actionIndex,
                replayContext,
            });
            input.attemptedActions.push(prepared);
            const result = await executePreparedActionHandler({
                prepared,
                scope: input.scope,
                preparedActions: input.preparedActions,
                actionIndex,
                options: input.options,
                undoEntryIds: input.undoEntryIds,
                deviceParameterRuntimeAuthority,
            });
            applyPreparedHandlerResult({ prepared, result, attemptedActions: input.attemptedActions });
            executedActions.push(prepared);
        }
        assertExecutionAuthorized(input.options?.shouldExecute);
        return executedActions;
    } finally {
        for (const prepared of input.preparedActions) {
            prepared.commitValidation?.release();
        }
    }
}

function handlePreExecutionStorageFailure(input: {
    error: unknown;
    abort: () => void;
    validationActions: readonly AppAction[];
    batchLogger: BatchLogger;
}): ExecuteAppActionBatchResult {
    input.abort();
    commitRedoInverseCapture({ phase: 'discard', actions: input.validationActions });
    const reason = failureReason(input.error);
    input.batchLogger.error(new Error('Action batch rejected before asynchronous execution', { cause: input.error }));
    if (input.error instanceof AutomergeStorageWriteConflictError) {
        return { status: 'conflicted', reason, actions: [] };
    }
    if (input.error instanceof AutomergeStorageTransactionValidationError) {
        return { status: 'conflicted', reason, actions: [], failureKind: 'verification' };
    }
    return { status: 'failed', reason, actions: [] };
}

function executionFailureResult(input: {
    error: unknown;
    reason: string;
    compensationFailure: string | null;
    rollbackFailure: string | null;
}): ExecuteAppActionBatchResult {
    const clean = !input.compensationFailure && !input.rollbackFailure;
    if (input.error instanceof AppActionBatchCancelledError && clean) {
        return { status: 'cancelled', reason: input.error.message, actions: [] };
    }
    if (
        (input.error instanceof AppActionConflictError || input.error instanceof AutomergeStorageWriteConflictError) &&
        clean
    ) {
        return conflictedBatchResult(input.error, input.reason);
    }
    if (input.error instanceof AppActionBatchApprovalError && clean) {
        return { status: 'rejected', reason: input.reason, actions: [] };
    }
    return { status: 'failed', reason: input.reason, actions: [] };
}

async function handleBatchExecutionFailure(input: {
    error: unknown;
    storageTransaction: ReturnedBatchStorageTransaction;
    attemptedActions: readonly PreparedBatchAction[];
    validationActions: readonly AppAction[];
    batchLogger: BatchLogger;
}): Promise<ExecuteAppActionBatchResult> {
    const { compensationFailure, rollbackFailure } = await recoverAttemptedBatchEffects({
        attemptedActions: input.attemptedActions,
        scope: input.storageTransaction.scope,
    });
    input.storageTransaction.abort();
    commitRedoInverseCapture({ phase: 'discard', actions: input.validationActions });
    const baseReason = failureReason(input.error);
    const reason = appendAbortFailures(baseReason, compensationFailure, rollbackFailure);
    input.batchLogger.error(new Error('Action batch handler failed', { cause: input.error }));
    return executionFailureResult({
        error: input.error,
        reason,
        compensationFailure,
        rollbackFailure,
    });
}

async function handlePostconditionValidationFailure(input: {
    error: unknown;
    storageTransaction: ReturnedBatchStorageTransaction;
    attemptedActions: readonly PreparedBatchAction[];
    validationActions: readonly AppAction[];
}): Promise<ExecuteAppActionBatchResult> {
    const { compensationFailure, rollbackFailure } = await recoverAttemptedBatchEffects({
        attemptedActions: input.attemptedActions,
        scope: input.storageTransaction.scope,
    });
    input.storageTransaction.abort();
    commitRedoInverseCapture({ phase: 'discard', actions: input.validationActions });
    if (compensationFailure || rollbackFailure) {
        return {
            status: 'failed',
            reason: appendAbortFailures(failureReason(input.error), compensationFailure, rollbackFailure),
            actions: [],
        };
    }
    if (input.error instanceof AutomergeStorageTransactionValidationError) {
        return {
            status: 'conflicted',
            reason: failureReason(input.error),
            actions: [],
            failureKind: 'verification',
        };
    }
    return { status: 'cancelled', reason: failureReason(input.error), actions: [] };
}

async function prepareBatchPostconditions(input: {
    storageTransaction: ReturnedBatchStorageTransaction;
    attemptedActions: readonly PreparedBatchAction[];
    validationActions: readonly AppAction[];
    options: ExecuteAppActionBatchOptions | undefined;
}): Promise<
    | { kind: 'ready'; postconditions: BatchPostconditions | undefined }
    | { kind: 'result'; result: ExecuteAppActionBatchResult }
> {
    try {
        const preparedPostconditions = input.storageTransaction.scope(() =>
            input.storageTransaction.value.validation?.preparePostconditions()
        );
        if (preparedPostconditions?.status === 'rejected') {
            throw new AutomergeStorageTransactionValidationError(preparedPostconditions.reason);
        }
        let postconditions: BatchPostconditions | undefined;
        if (preparedPostconditions) {
            postconditions = preparedPostconditions.postconditions;
        }
        assertExecutionAuthorized(input.options?.shouldExecute);
        return { kind: 'ready', postconditions };
    } catch (error) {
        return {
            kind: 'result',
            result: await handlePostconditionValidationFailure({
                error,
                storageTransaction: input.storageTransaction,
                attemptedActions: input.attemptedActions,
                validationActions: input.validationActions,
            }),
        };
    }
}

function startBatchStorageTransaction(input: {
    preparedActions: PreparedBatchAction[];
    batchValidation: ReadyCommandBatchValidation | null;
    productionBriefAdmission: ReturnType<typeof productionBriefAdmissionPort.capture>;
    options: ExecuteAppActionBatchOptions | undefined;
}) {
    const validationActions = input.preparedActions.map((prepared) => prepared.action);
    const attemptedActions: PreparedBatchAction[] = [];
    const storageTransaction = runWithAutomergeStorageTransaction<BatchStorageValue>(
        input.options?.snapshotTransaction,
        (scope) => {
            const executionValidation = scope(() => input.batchValidation?.prepareExecution());
            if (executionValidation?.status === 'rejected') {
                throw new AutomergeStorageTransactionValidationError(executionValidation.reason);
            }
            return {
                validation: executionValidation?.validation,
                execution: executePreparedBatch({
                    preparedActions: input.preparedActions,
                    scope,
                    attemptedActions,
                    options: input.options,
                    undoEntryIds: input.options?.undoEntryIds,
                }),
            };
        },
        { message: input.options?.groupLabel ?? `Execute ${String(input.preparedActions.length)} actions` }
    );
    storageTransaction.validateCommit(getProjectMutationAdmissionFailure);
    storageTransaction.validateCommit(() => {
        if (input.productionBriefAdmission.allowsCurrent()) {
            return null;
        }
        return 'Action batch conflicts with locked production intent';
    });
    return { validationActions, attemptedActions, storageTransaction };
}

export async function executePreparedAppActionBatch(input: {
    preparedActions: PreparedBatchAction[];
    batchValidation: ReadyCommandBatchValidation | null;
    productionBriefAdmission: ReturnType<typeof productionBriefAdmissionPort.capture>;
    options: ExecuteAppActionBatchOptions | undefined;
    batchLogger: BatchLogger;
}): Promise<ExecuteAppActionBatchResult> {
    const { validationActions, attemptedActions, storageTransaction } = startBatchStorageTransaction(input);
    if (storageTransaction.status === 'threw') {
        return handlePreExecutionStorageFailure({
            error: storageTransaction.error,
            abort: () => storageTransaction.abort(),
            validationActions,
            batchLogger: input.batchLogger,
        });
    }
    let executedActions: PreparedBatchAction[];
    try {
        executedActions = await storageTransaction.value.execution;
    } catch (error) {
        return handleBatchExecutionFailure({
            error,
            storageTransaction,
            attemptedActions,
            validationActions,
            batchLogger: input.batchLogger,
        });
    }
    if (executedActions.length === 0) {
        storageTransaction.abort();
        commitRedoInverseCapture({ phase: 'discard', actions: validationActions });
        return { status: 'no-op', actions: [] };
    }
    const postconditionPreparation = await prepareBatchPostconditions({
        storageTransaction,
        attemptedActions,
        validationActions,
        options: input.options,
    });
    if (postconditionPreparation.kind === 'result') {
        return postconditionPreparation.result;
    }
    const commitValidations = [];
    for (const prepared of executedActions) {
        if (prepared.commitValidation) {
            commitValidations.push(prepared.commitValidation);
        }
    }
    registerHandlerCommitValidation(storageTransaction, commitValidations, postconditionPreparation.postconditions);
    const committedActions = executedActions.map(({ requestedAction }) => requestedAction);
    const captureActions = executedActions.map(({ action }) => action);
    const executedBatchActions = executedActions.map(createExecutedBatchAction);
    return commitExecutedBatch({
        executedActions,
        committedActions,
        captureActions,
        executedBatchActions,
        storageTransaction,
        attemptedActions,
        validationActions,
        options: input.options,
        batchLogger: input.batchLogger,
    });
}

function assertExecutionAuthorized(shouldExecute: ExecuteOptions['shouldExecute'] | undefined): void {
    if (shouldExecute && !shouldExecute()) {
        throw new AppActionBatchCancelledError();
    }
}
