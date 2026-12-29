import {
    AutomergeStorageTransactionCommittedError,
    AutomergeStorageTransactionValidationError,
} from '#/infra/store/storage/createAutomergeStorage';

import { runActionHistoryStaging } from '../../stores/actionReplayCapabilities';
import { recordUndoNavigationWrite } from '../../stores/undoNavigationStore';
import { actionHistoryMetadataPort } from '../actionHistoryMetadataPort';
import { appendAbortFailures } from '../appendAbortFailures';
import { commitRedoInverseCapture } from '../commitRedoInverseCapture';

import { runBatchPostCommitEffects } from './postCommit';
import { recoverAttemptedBatchEffects } from './recovery';

import type { AppAction, ExecuteOptions } from '#/utils/handlerContract';
import type { ActionHistoryMetadata } from '../actionHistoryMetadataPort';
import type {
    BatchLogger,
    ExecuteAppActionBatchOptions,
    ExecuteAppActionBatchResult,
    ExecutedBatchAction,
    PendingPostCommitEffect,
    PreparedBatchAction,
    ReturnedBatchStorageTransaction,
} from './contract';

function failureReason(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function prepareBatchHistoryMetadata(
    preparedActions: readonly PreparedBatchAction[],
    options: ExecuteOptions | undefined
): ReadonlyMap<string, ActionHistoryMetadata> {
    const entries = new Map<string, ActionHistoryMetadata>();
    for (const { action, description, envelope, handler, label } of preparedActions) {
        if (options?.skipUndo || !handler.undoable || description === null) {
            continue;
        }
        const groupId = handler.batchExecution === 'singleton' ? undefined : options?.groupId;
        entries.set(envelope.commandId, {
            id: envelope.commandId,
            label,
            actionKind: action.type,
            source: options?.source ?? 'manual',
            timestamp: envelope.issuedAt,
            groupId,
            groupLabel: groupId ? options?.groupLabel : undefined,
            reverted: false,
        });
    }
    return entries;
}

function getPreparedPendingPostCommitEffect(prepared: PreparedBatchAction): PendingPostCommitEffect {
    const base = {
        commandId: prepared.envelope.commandId,
        operation: prepared.action.type,
        reason: 'Post-commit effect has not completed',
        state: 'pending' as const,
    };
    if (prepared.postCommitEffect?.kind === 'runtime-graph') {
        return { ...base, kind: 'runtime-graph', remediation: prepared.postCommitEffect.remediation };
    }
    return {
        ...base,
        kind: 'external-effect',
        remediation:
            prepared.postCommitEffect?.remediation ?? (prepared.afterAmbiguousCommit ? 'reconcile' : 'manual-repair'),
    };
}

async function reconcileAmbiguousRuntime(actions: readonly PreparedBatchAction[]): Promise<string | null> {
    const failures: string[] = [];
    for (const action of actions) {
        if (!action.afterAmbiguousCommit) {
            continue;
        }
        try {
            await action.afterAmbiguousCommit();
        } catch (error) {
            failures.push(`${action.action.type}: ${failureReason(error)}`);
        }
    }
    if (failures.length === 0) {
        return null;
    }
    return `runtime reconciliation failed: ${failures.join('; ')}`;
}

async function ambiguousCommitResult(input: {
    error: unknown;
    executedActions: readonly PreparedBatchAction[];
    captureActions: readonly AppAction[];
    options: ExecuteAppActionBatchOptions | undefined;
    batchLogger: BatchLogger;
}): Promise<ExecuteAppActionBatchResult> {
    let observerWarning: string | null = null;
    try {
        input.options?.onAmbiguousCommit?.();
    } catch (observerError) {
        observerWarning = `Ambiguous commit observer failed: ${failureReason(observerError)}`;
        input.batchLogger.error(new Error(observerWarning, { cause: observerError }));
    }
    commitRedoInverseCapture({ phase: 'published', actions: input.captureActions });
    const reason = failureReason(input.error);
    input.batchLogger.error(new Error('Action batch storage commit failed', { cause: input.error }));
    let publicationWarning: string | null = null;
    try {
        for (const executed of input.executedActions) {
            executed.commitValidation?.afterPublication?.();
        }
    } catch (publicationError) {
        publicationWarning = failureReason(publicationError);
    }
    const reconciliationWarning = await reconcileAmbiguousRuntime(input.executedActions);
    commitRedoInverseCapture({ phase: 'settle', actions: input.captureActions });
    const warnings = [observerWarning, publicationWarning, reconciliationWarning].filter(
        (warning): warning is string => warning !== null
    );
    let ambiguousReason = reason;
    if (warnings.length > 0) {
        ambiguousReason = `${reason}; ${warnings.join('; ')}`;
    }
    return { status: 'ambiguous', actions: [], reason: ambiguousReason };
}

async function handleBatchCommitFailure(input: {
    error: unknown;
    storageTransaction: ReturnedBatchStorageTransaction;
    attemptedActions: readonly PreparedBatchAction[];
    executedActions: readonly PreparedBatchAction[];
    captureActions: readonly AppAction[];
    validationActions: readonly AppAction[];
    options: ExecuteAppActionBatchOptions | undefined;
    batchLogger: BatchLogger;
}): Promise<ExecuteAppActionBatchResult> {
    if (input.error instanceof AutomergeStorageTransactionCommittedError) {
        return ambiguousCommitResult({
            error: input.error,
            executedActions: input.executedActions,
            captureActions: input.captureActions,
            options: input.options,
            batchLogger: input.batchLogger,
        });
    }
    const reason = failureReason(input.error);
    input.batchLogger.error(new Error('Action batch storage commit failed', { cause: input.error }));
    const { compensationFailure, rollbackFailure } = await recoverAttemptedBatchEffects({
        attemptedActions: input.attemptedActions,
        scope: input.storageTransaction.scope,
    });
    input.storageTransaction.abort();
    commitRedoInverseCapture({ phase: 'discard', actions: input.validationActions });
    if (compensationFailure || rollbackFailure) {
        return {
            status: 'failed',
            reason: appendAbortFailures(reason, compensationFailure, rollbackFailure),
            actions: [],
        };
    }
    if (input.error instanceof AutomergeStorageTransactionValidationError) {
        return { status: 'conflicted', reason, actions: [], failureKind: 'verification' };
    }
    return { status: 'failed', reason, actions: [] };
}

export async function commitExecutedBatch(input: {
    executedActions: PreparedBatchAction[];
    committedActions: readonly AppAction[];
    captureActions: readonly AppAction[];
    executedBatchActions: ExecutedBatchAction[];
    storageTransaction: ReturnedBatchStorageTransaction;
    attemptedActions: readonly PreparedBatchAction[];
    validationActions: readonly AppAction[];
    options: ExecuteAppActionBatchOptions | undefined;
    batchLogger: BatchLogger;
}): Promise<ExecuteAppActionBatchResult> {
    const historyMetadata: ReadonlyMap<string, ActionHistoryMetadata> = prepareBatchHistoryMetadata(
        input.executedActions,
        input.options
    );
    let evictedEntryIds: string[] = [];
    const replayWroteProject =
        input.options?.undoEntryIds !== undefined && input.storageTransaction.hasProjectWrites();

    try {
        input.storageTransaction.scope(() => {
            // History metadata is durable command state; replay and Undo
            // capabilities remain unpublished until the commit succeeds.
            if (historyMetadata.size > 0) {
                evictedEntryIds = runActionHistoryStaging(() =>
                    actionHistoryMetadataPort.recordBatch([...historyMetadata.values()])
                );
            }
            const pendingEffects: PendingPostCommitEffect[] = [];
            for (const executed of input.executedActions) {
                if (executed.afterCommit) {
                    pendingEffects.push(getPreparedPendingPostCommitEffect(executed));
                }
            }
            input.options?.onProjectCommitPrepared?.({
                status: 'committed',
                actions: input.executedBatchActions,
                pendingEffects,
            });
        });
        input.storageTransaction.commit();
        if (replayWroteProject) {
            recordUndoNavigationWrite();
        }
    } catch (error) {
        if (error instanceof AutomergeStorageTransactionCommittedError && replayWroteProject) {
            recordUndoNavigationWrite();
        }
        return handleBatchCommitFailure({
            error,
            storageTransaction: input.storageTransaction,
            attemptedActions: input.attemptedActions,
            executedActions: input.executedActions,
            captureActions: input.captureActions,
            validationActions: input.validationActions,
            options: input.options,
            batchLogger: input.batchLogger,
        });
    }

    commitRedoInverseCapture({ phase: 'published', actions: input.captureActions });
    const warningDetails = await runBatchPostCommitEffects({
        executedActions: input.executedActions,
        committedActions: input.committedActions,
        options: input.options,
        historyMetadata,
        evictedEntryIds,
        batchLogger: input.batchLogger,
    });
    commitRedoInverseCapture({ phase: 'settle', actions: input.captureActions });
    if (warningDetails.length > 0) {
        return {
            status: 'committed-with-warning',
            actions: input.executedBatchActions,
            warning: warningDetails.map(({ message }) => message).join('; '),
            warningDetails,
        };
    }
    return { status: 'committed', actions: input.executedBatchActions };
}
