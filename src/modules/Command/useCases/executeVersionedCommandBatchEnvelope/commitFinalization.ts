import { logger } from '#/infra/logger/appLogger';

import { commandBatchExecutionAuthorityPort } from '../commandBatchExecutionAuthorityPort';
import { commandBatchIdempotencyPort } from '../commandBatchIdempotencyPort';
import { commandProjectRevisionPort } from '../commandProjectRevisionPort';
import { consumeCommandApprovalBinding } from '../consumeCommandApprovalBinding';
import { createVerifiedBatchReceipt } from '../createVerifiedBatchReceipt';
import { executeVersionedCommandBatch } from '../executeVersionedCommandBatch';
import { getProjectCommandBatchIdempotencyCheckpoint } from '../getProjectCommandBatchIdempotencyCheckpoint';
import { getVersionedCommandBatchDivergenceTargetIds } from '../getVersionedCommandBatchDivergenceTargetIds';
import { parseStoredVerifiedBatchReceipt } from '../parseStoredVerifiedBatchReceipt';
import { persistProjectCommandBatchIdempotencyCheckpoint } from '../persistProjectCommandBatchIdempotencyCheckpoint';
import { prepareCommandBatchPreflight } from '../prepareCommandBatchPreflight';
import { recordProjectCommandBatchIdempotencyCheckpoint } from '../recordProjectCommandBatchIdempotencyCheckpoint';
import { serializeVersionedCommandEnvelope } from '../serializeVersionedCommandEnvelope';

import type { VersionedCommandBatchEnvelope } from '../../models/VersionedCommandBatchEnvelope';
import type { CommandApprovalBinding } from '../commandApprovalBinding';
import type { resolveVersionedCommandBatchBindings } from '../resolveVersionedCommandBatchBindings';
import type {
    ExecuteVersionedCommandBatchEnvelopeInput,
    ProjectCommitRecoveryPreparation,
    ProjectCommitRecoveryState,
} from './contract';

const PROJECT_COMMIT_RECOVERY_WARNING =
    'The atomic project commit is durable, but post-commit receipt finalization was interrupted.';
const PROJECT_RECEIPT_REVISION_WARNING =
    'Resulting project heads are omitted because the verified receipt is itself journaled in project truth.';

type BatchExecutionResult = Awaited<ReturnType<typeof executeVersionedCommandBatch>>;
type VerifiedBatchReceipt = ReturnType<typeof createVerifiedBatchReceipt>;
type ResolvedBatchCommands = ReturnType<typeof resolveVersionedCommandBatchBindings>;
type VersionedBatchExecutionOptions = NonNullable<Parameters<typeof executeVersionedCommandBatch>[0]['options']>;
type ProjectCheckpointEnvelope = Parameters<typeof getProjectCommandBatchIdempotencyCheckpoint>[0] & {
    baseRevision: string;
    batchId: string;
    commands: Parameters<typeof parseStoredVerifiedBatchReceipt>[0]['commands'];
    runId: string;
};

type StorageCommitRevisionState = {
    exactStorageCommitRevision: string | undefined;
    storageCommitRevisionError: Error | null;
};

type CommitFinalizationContext = {
    commandInput: ExecuteVersionedCommandBatchEnvelopeInput;
    envelope: VersionedCommandBatchEnvelope;
    resolvedEnvelope: VersionedCommandBatchEnvelope;
    resolvedCommands: ResolvedBatchCommands;
    batchContentHash: string;
    observedBaseRevision: string | null;
    receiptWarnings: string[];
    projectCommitRecovery: ProjectCommitRecoveryState;
    approvalBinding: CommandApprovalBinding;
    revisionState: StorageCommitRevisionState;
};

function getStorageCommitRevisionFailureMessage(error: Error | null): string {
    return error?.message ?? 'exact storage-commit revision evidence is unavailable';
}

function reportUnavailableProjectCommitFinalization(
    options: ExecuteVersionedCommandBatchEnvelopeInput['options'],
    error: unknown
): void {
    const reason = error instanceof Error ? error.message : String(error);
    try {
        options?.onProjectCommitFinalizationUnavailable?.({ reason });
    } catch (observerError) {
        // Finalization observers never alter the durable command result.
        void observerError;
    }
}

async function releaseFailedExecutionIdempotencyClaim(input: {
    projectId: string;
    idempotencyKey: string;
    contentHash: string;
}): Promise<void> {
    try {
        await commandBatchIdempotencyPort.release(input);
    } catch (releaseError: unknown) {
        // The execution error stays the outcome the caller sees; the failed release is reported, not raised.
        logger.error(
            new Error('Command batch idempotency release failed after the batch execution failed', {
                cause: releaseError,
            })
        );
    }
}

function reportVerifiedFinalizedProjectCommit(input: {
    baseRevision: string;
    batchId: string;
    commands: Parameters<typeof parseStoredVerifiedBatchReceipt>[0]['commands'];
    contentHash: string;
    exactStorageCommitRevision: string | undefined;
    finalProjectReceipt: VerifiedBatchReceipt;
    idempotencyKey: string;
    options: ExecuteVersionedCommandBatchEnvelopeInput['options'];
    projectId: string;
    runId: string;
    storageCommitRevisionError: Error | null;
}): void {
    const { exactStorageCommitRevision, options } = input;
    try {
        const checkpoint = getProjectCommandBatchIdempotencyCheckpoint({
            projectId: input.projectId,
            idempotencyKey: input.idempotencyKey,
            contentHash: input.contentHash,
        });
        if (checkpoint.status !== 'complete' && checkpoint.status !== 'pending') {
            throw new Error('The durable project checkpoint is unavailable for finalization evidence.');
        }
        const serializedFinalReceipt = JSON.stringify(input.finalProjectReceipt);
        if (checkpoint.serializedReceipt !== serializedFinalReceipt) {
            throw new Error('The durable project checkpoint does not contain the exact finalized receipt.');
        }
        const durableFinalReceipt = parseStoredVerifiedBatchReceipt({
            baseRevision: input.baseRevision,
            batchId: input.batchId,
            commands: input.commands,
            contentHash: input.contentHash,
            runId: input.runId,
            serializedReceipt: checkpoint.serializedReceipt,
        });
        if (!durableFinalReceipt) {
            throw new Error('The durable project checkpoint receipt is invalid for finalization evidence.');
        }
        if (exactStorageCommitRevision === undefined) {
            throw input.storageCommitRevisionError ?? new Error('The exact storage-commit revision is unavailable.');
        }
        options?.onProjectCommitFinalized?.({
            receipt: durableFinalReceipt,
            revision: exactStorageCommitRevision,
        });
    } catch (error) {
        reportUnavailableProjectCommitFinalization(options, error);
    }
}

function settlePreparedProjectCommitRecovery(input: {
    preparation: ProjectCommitRecoveryPreparation | null;
    envelope: ProjectCheckpointEnvelope;
}): void {
    if (!input.preparation) {
        return;
    }
    let checkpoint: ReturnType<typeof getProjectCommandBatchIdempotencyCheckpoint>;
    try {
        checkpoint = getProjectCommandBatchIdempotencyCheckpoint(input.envelope);
    } catch (error) {
        // Without project truth, keep the prepared capsule so restart recovery can decide safely.
        void error;
        return;
    }
    if (checkpoint.status === 'pending') {
        const receipt = parseStoredVerifiedBatchReceipt({
            baseRevision: input.envelope.baseRevision,
            batchId: input.envelope.batchId,
            commands: input.envelope.commands,
            contentHash: input.envelope.contentHash,
            runId: input.envelope.runId,
            serializedReceipt: checkpoint.serializedReceipt,
        });
        if (receipt?.pendingEffects.length) {
            try {
                input.preparation.promote({ receipt });
            } catch (promoteError) {
                // The prepared capsule remains durable and can be promoted from the project checkpoint after restart.
                void promoteError;
            }
            return;
        }
    }
    try {
        input.preparation.discard();
    } catch (discardError) {
        // A stale prepared capsule is rejected against project truth before recovery and is pruned on restart.
        void discardError;
    }
}

function settlementEnvelope(context: CommitFinalizationContext): ProjectCheckpointEnvelope {
    return {
        baseRevision: context.envelope.baseRevision,
        batchId: context.envelope.batchId,
        commands: context.envelope.commands,
        contentHash: context.batchContentHash,
        idempotencyKey: context.envelope.idempotencyKey,
        projectId: context.envelope.projectId,
        runId: context.envelope.runId,
    };
}

function recordPreparedProjectCommit(
    context: CommitFinalizationContext,
    committedResult: Parameters<NonNullable<VersionedBatchExecutionOptions['onProjectCommitPrepared']>>[0]
): void {
    const recoveryResult = {
        status: 'committed-with-warning' as const,
        actions: committedResult.actions,
        warning: PROJECT_COMMIT_RECOVERY_WARNING,
        warningDetails: [
            { kind: 'observer' as const, message: PROJECT_COMMIT_RECOVERY_WARNING },
            ...committedResult.pendingEffects.map((pendingEffect) => ({
                kind: 'external-effect' as const,
                commandId: pendingEffect.commandId,
                message: pendingEffect.reason,
                pendingEffect,
            })),
        ],
    };
    context.projectCommitRecovery.receipt = createVerifiedBatchReceipt({
        contentHash: context.batchContentHash,
        envelope: context.resolvedEnvelope,
        observedBaseRevision: context.observedBaseRevision,
        receiptWarnings: [...context.receiptWarnings, PROJECT_RECEIPT_REVISION_WARNING],
        resultingRevision: null,
        result: recoveryResult,
    });
    recordProjectCommandBatchIdempotencyCheckpoint({
        projectId: context.envelope.projectId,
        idempotencyKey: context.envelope.idempotencyKey,
        contentHash: context.batchContentHash,
        state: 'effects-pending',
        serializedReceipt: JSON.stringify(context.projectCommitRecovery.receipt),
    });
    context.projectCommitRecovery.preparation =
        context.commandInput.options?.onProjectCommitCheckpoint?.({
            receipt: context.projectCommitRecovery.receipt,
        }) ?? null;
    context.commandInput.onProjectCommitPrepared?.();
}

function buildExecutionOptions(context: CommitFinalizationContext): VersionedBatchExecutionOptions {
    const callerShouldExecute = context.commandInput.options?.shouldExecute;
    const callerOnCommitted = context.commandInput.options?.onCommitted;
    return {
        ...context.commandInput.options,
        authorizeFirstHandler: () => {
            const approval = consumeCommandApprovalBinding({
                approvalBinding: context.approvalBinding,
                authority: context.commandInput.authority,
                serialized: context.commandInput.serialized,
            });
            if (approval.status === 'invalid') {
                return approval.reason;
            }
            return null;
        },
        groupId: context.envelope.batchId,
        shouldExecute: () => commandBatchExecutionAuthorityPort.canExecute() && (callerShouldExecute?.() ?? true),
        onCommitted: (actions) => {
            try {
                context.revisionState.exactStorageCommitRevision = commandProjectRevisionPort.capture();
            } catch (error) {
                context.revisionState.storageCommitRevisionError =
                    error instanceof Error ? error : new Error('Unknown storage-commit revision capture failure.');
            }
            callerOnCommitted?.(actions);
        },
        onProjectCommitPrepared: (committedResult) => {
            recordPreparedProjectCommit(context, committedResult);
        },
        prepareValidation: ({ allowCompatibleProjectDivergence }) =>
            prepareCommandBatchPreflight(context.resolvedEnvelope, { allowCompatibleProjectDivergence }),
        requireCompensation: true,
    };
}

function buildExecutionRequest(context: CommitFinalizationContext): Parameters<typeof executeVersionedCommandBatch>[0] {
    return {
        commands: context.resolvedCommands.map((command) =>
            serializeVersionedCommandEnvelope({ ...command, groupId: context.envelope.batchId })
        ),
        divergenceTargetIds: getVersionedCommandBatchDivergenceTargetIds(context.resolvedEnvelope),
        normalizedProjectRevision: context.envelope.baseRevision,
        options: buildExecutionOptions(context),
    };
}

function resultingRevisionFor(context: CommitFinalizationContext, result: BatchExecutionResult): string | null {
    if (result.status === 'committed' || result.status === 'committed-with-warning') {
        const resultingRevision = context.revisionState.exactStorageCommitRevision ?? null;
        if (resultingRevision === null) {
            const reason = getStorageCommitRevisionFailureMessage(context.revisionState.storageCommitRevisionError);
            context.receiptWarnings.push(`Resulting project revision could not be captured: ${reason}`);
        }
        return resultingRevision;
    }
    try {
        return commandProjectRevisionPort.capture();
    } catch (error) {
        context.receiptWarnings.push(
            `Resulting project revision could not be captured: ${error instanceof Error ? error.message : String(error)}`
        );
        return null;
    }
}

function createFinalizedResult(result: BatchExecutionResult, receipt: VerifiedBatchReceipt) {
    return { ...result, receipt };
}

type FinalizedBatchResult = ReturnType<typeof createFinalizedResult>;

function initialFinalizedResult(
    context: CommitFinalizationContext,
    result: BatchExecutionResult,
    resultingRevision: string | null
): FinalizedBatchResult {
    return createFinalizedResult(
        result,
        createVerifiedBatchReceipt({
            contentHash: context.batchContentHash,
            envelope: context.resolvedEnvelope,
            observedBaseRevision: context.observedBaseRevision,
            receiptWarnings: context.receiptWarnings,
            resultingRevision,
            result,
        })
    );
}

function finalizationEvidenceRejection(options: ExecuteVersionedCommandBatchEnvelopeInput['options']): unknown {
    try {
        if (options?.shouldFinalizeProjectCommit?.() === false) {
            return new Error(
                'The project changed outside the confirmed command before finalization evidence was recorded.'
            );
        }
    } catch (error) {
        return error;
    }
    return null;
}

function persistFinalProjectReceipt(
    context: CommitFinalizationContext,
    result: BatchExecutionResult
): { projectReceipt: VerifiedBatchReceipt | null; persistenceError: unknown } {
    try {
        const hasPendingExternalEffect =
            result.status === 'committed-with-warning' &&
            result.warningDetails?.some(({ kind }) => kind === 'external-effect') === true;
        const projectReceipt = createVerifiedBatchReceipt({
            contentHash: context.batchContentHash,
            envelope: context.resolvedEnvelope,
            observedBaseRevision: context.observedBaseRevision,
            receiptWarnings: [...context.receiptWarnings, PROJECT_RECEIPT_REVISION_WARNING],
            resultingRevision: null,
            result,
        });
        persistProjectCommandBatchIdempotencyCheckpoint({
            projectId: context.envelope.projectId,
            idempotencyKey: context.envelope.idempotencyKey,
            contentHash: context.batchContentHash,
            state: hasPendingExternalEffect ? 'effects-pending' : 'complete',
            serializedReceipt: JSON.stringify(projectReceipt),
        });
        return { projectReceipt, persistenceError: null };
    } catch (error) {
        return { projectReceipt: null, persistenceError: error };
    }
}

function finalizeCommittedProjectResult(input: {
    context: CommitFinalizationContext;
    result: BatchExecutionResult;
    finalized: FinalizedBatchResult;
}): FinalizedBatchResult {
    const { context, result } = input;
    let finalized = input.finalized;
    const finalizationEvidenceError = finalizationEvidenceRejection(context.commandInput.options);
    const persisted = persistFinalProjectReceipt(context, result);
    if (persisted.projectReceipt) {
        finalized = { ...finalized, receipt: persisted.projectReceipt };
    } else if (context.projectCommitRecovery.receipt) {
        finalized = {
            status: 'committed-with-warning' as const,
            actions: result.actions,
            warning: PROJECT_COMMIT_RECOVERY_WARNING,
            warningDetails: [{ kind: 'observer' as const, message: PROJECT_COMMIT_RECOVERY_WARNING }],
            receipt: context.projectCommitRecovery.receipt,
        };
    }
    if (finalizationEvidenceError !== null) {
        reportUnavailableProjectCommitFinalization(context.commandInput.options, finalizationEvidenceError);
    } else if (persisted.persistenceError !== null || persisted.projectReceipt === null) {
        reportUnavailableProjectCommitFinalization(
            context.commandInput.options,
            persisted.persistenceError ??
                new Error('The durable project checkpoint could not be persisted for finalization evidence.')
        );
    } else {
        reportVerifiedFinalizedProjectCommit({
            baseRevision: context.envelope.baseRevision,
            batchId: context.envelope.batchId,
            commands: context.envelope.commands,
            contentHash: context.batchContentHash,
            exactStorageCommitRevision: context.revisionState.exactStorageCommitRevision,
            finalProjectReceipt: persisted.projectReceipt,
            idempotencyKey: context.envelope.idempotencyKey,
            options: context.commandInput.options,
            projectId: context.envelope.projectId,
            runId: context.envelope.runId,
            storageCommitRevisionError: context.revisionState.storageCommitRevisionError,
        });
    }
    return finalized;
}

async function completeIdempotencyReceipt(input: {
    context: CommitFinalizationContext;
    result: BatchExecutionResult;
    finalized: FinalizedBatchResult;
    resultingRevision: string | null;
}): Promise<FinalizedBatchResult> {
    const { context, result, finalized } = input;
    try {
        await commandBatchIdempotencyPort.complete({
            projectId: context.envelope.projectId,
            idempotencyKey: context.envelope.idempotencyKey,
            contentHash: context.batchContentHash,
            serializedReceipt: JSON.stringify(finalized.receipt),
        });
    } catch (error) {
        if (result.status === 'committed' || result.status === 'committed-with-warning') {
            return finalized;
        }
        const warning = `Verified idempotency receipt could not be persisted: ${
            error instanceof Error ? error.message : String(error)
        }.`;
        return createFinalizedResult(
            result,
            createVerifiedBatchReceipt({
                contentHash: context.batchContentHash,
                envelope: context.resolvedEnvelope,
                observedBaseRevision: context.observedBaseRevision,
                receiptWarnings: [...context.receiptWarnings, warning],
                resultingRevision: input.resultingRevision,
                result,
            })
        );
    }
    return finalized;
}

async function finalizeExecutedBatch(
    context: CommitFinalizationContext,
    result: BatchExecutionResult
): Promise<FinalizedBatchResult> {
    const resultingRevision = resultingRevisionFor(context, result);
    let finalized = initialFinalizedResult(context, result, resultingRevision);
    if (result.status === 'committed' || result.status === 'committed-with-warning') {
        finalized = finalizeCommittedProjectResult({ context, result, finalized });
    }
    settlePreparedProjectCommitRecovery({
        preparation: context.projectCommitRecovery.preparation,
        envelope: settlementEnvelope(context),
    });
    return completeIdempotencyReceipt({
        context,
        result,
        finalized,
        resultingRevision,
    });
}

export async function executeAndFinalizeVersionedCommandBatch(input: {
    commandInput: ExecuteVersionedCommandBatchEnvelopeInput;
    envelope: VersionedCommandBatchEnvelope;
    resolvedEnvelope: VersionedCommandBatchEnvelope;
    resolvedCommands: ResolvedBatchCommands;
    batchContentHash: string;
    observedBaseRevision: string | null;
    receiptWarnings: string[];
    projectCommitRecovery: ProjectCommitRecoveryState;
    approvalBinding: CommandApprovalBinding;
}) {
    const context: CommitFinalizationContext = {
        ...input,
        revisionState: {
            exactStorageCommitRevision: undefined,
            storageCommitRevisionError: null,
        },
    };
    let result: BatchExecutionResult;
    try {
        result = await executeVersionedCommandBatch(buildExecutionRequest(context));
    } catch (error) {
        settlePreparedProjectCommitRecovery({
            preparation: context.projectCommitRecovery.preparation,
            envelope: settlementEnvelope(context),
        });
        await releaseFailedExecutionIdempotencyClaim({
            projectId: context.envelope.projectId,
            idempotencyKey: context.envelope.idempotencyKey,
            contentHash: context.batchContentHash,
        });
        throw error;
    }
    return finalizeExecutedBatch(context, result);
}
