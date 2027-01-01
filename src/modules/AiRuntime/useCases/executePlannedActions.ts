import { logger } from '#/infra/logger/appLogger';
import {
    executeVersionedCommandBatchEnvelope,
    generateGroupId,
    type createVerifiedBatchReceipt,
} from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { AiProposalInvalidatedError } from '../errors/AiProposalInvalidatedError';

import { approvedProjectRevision } from './approvedProjectRevision';
import { getProjectCommitFinalizationWarning } from './getProjectCommitFinalizationWarning';
import { getVerifiedBatchReplayDisposition } from './getVerifiedBatchReplayDisposition';
import { notifyAiChange } from './notifyAiChange';
import { prepareAgentRunPendingEffectContinuation } from './prepareAgentRunPendingEffectContinuation';
import { recordAiActionGroup } from './recordAiActionGroup';

type CommandBatchInput =
    | {
          commandBatch: Pick<
              Parameters<typeof executeVersionedCommandBatchEnvelope>[0],
              'approvalBinding' | 'authority' | 'serialized'
          >;
          legacyExecution?: never;
      }
    | {
          commandBatch?: never;
          legacyExecution: true;
      };

type ExecutePlannedActionsInput = CommandBatchInput & {
    prompt: string;
    actions: readonly AppAction[];
    projectRevision: string;
    executionMode?: 'atomic';
    signal?: AbortSignal;
    successVerb?: 'Executed' | 'Confirmed';
    unplannedChordNotice?: string | null;
    group?: ReturnType<typeof generateGroupId>;
    onProjectCommitPrepared?: () => void;
    getApprovalBindingRejection?: () => { reason: string; stale: boolean } | null;
};

type ExecutedAction = {
    actionType: AppAction['type'];
    label: string;
};

type VerifiedBatchReceipt = ReturnType<typeof createVerifiedBatchReceipt>;

type SettledBatchResult = Awaited<ReturnType<typeof executeVersionedCommandBatchEnvelope>>;

type ExecutePlannedActionsResult =
    | {
          status: 'committed';
          actions: ExecutedAction[];
          commitWarning?: string;
          committedRevision?: string;
          finalizationEvidenceFailure?: string;
          receipt?: VerifiedBatchReceipt;
          reportingWarning?: string;
      }
    | {
          status: 'executed';
          actions: ExecutedAction[];
          executionWarning?: string;
          receipt?: VerifiedBatchReceipt;
          reportingWarning?: string;
      }
    | { status: 'no-op' }
    | { status: 'cancelled' }
    | { status: 'invalidated'; reason: string }
    | { status: 'ambiguous' | 'failed'; reason: string };

function failureReason(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function appendChordNotice(summary: string, notice: string | null | undefined): string {
    const chordNotice = notice?.trim();
    if (!chordNotice) {
        return summary;
    }
    const trimmedSummary = summary.trimEnd();
    const separator = /[.!?]["'”’)]?$/u.test(trimmedSummary) ? ' ' : '. ';
    return `${trimmedSummary}${separator}${chordNotice}`;
}

// The pre-execution gate attaches its own divergence classification to the
// conflicted result it produced; only an incompatible one (mayReapply false)
// is the project-changed event, while every unclassified conflict stays a
// plain failure.
function isIncompatibleDivergenceConflict(batchResult: SettledBatchResult): boolean {
    return (
        batchResult.status === 'conflicted' &&
        'divergence' in batchResult &&
        batchResult.divergence?.mayReapply === false
    );
}

export async function executePlannedActions(input: ExecutePlannedActionsInput): Promise<ExecutePlannedActionsResult> {
    if (input.legacyExecution) {
        return { status: 'failed', reason: 'Legacy planned-action execution is not authorized' };
    }

    const group = input.group ?? generateGroupId(input.prompt);
    let revisionInvalidated = false;
    let finalizedProjectRevision: string | undefined;
    let finalizationEvidenceFailure: string | undefined;

    function shouldExecute(): boolean {
        revisionInvalidated = !approvedProjectRevision.matchesLive(input.projectRevision);
        return input.signal?.aborted !== true && !revisionInvalidated;
    }

    const executionOptions = {
        ...group,
        source: 'prompt' as const,
        requireCompensation: input.executionMode === 'atomic',
        shouldExecute,
        signal: input.signal,
        onProjectCommitCheckpoint: ({ receipt }: { receipt: VerifiedBatchReceipt }) => {
            return prepareAgentRunPendingEffectContinuation({
                runId: receipt.runId,
                receipt,
                commandBatch: input.commandBatch,
                getFinalizedRevision: () => finalizedProjectRevision,
            });
        },
        onProjectCommitFinalized: ({ revision }: { revision: string }) => {
            finalizedProjectRevision = revision;
        },
        onProjectCommitFinalizationUnavailable: ({ reason }: { reason: string }) => {
            finalizationEvidenceFailure = reason;
        },
    };
    const batchResult = await executeVersionedCommandBatchEnvelope({
        ...input.commandBatch,
        onProjectCommitPrepared: input.onProjectCommitPrepared,
        options: executionOptions,
    });

    if (batchResult.status === 'previewed') {
        batchResult.resource.release();
        return { status: 'failed', reason: 'A planned action batch cannot execute in preview mode' };
    }

    if (batchResult.status === 'idempotent-replay') {
        const replay = getVerifiedBatchReplayDisposition(batchResult.receipt);
        if (replay.status === 'committed') {
            return {
                status: 'committed',
                actions: [],
                ...(replay.warning ? { commitWarning: replay.warning } : {}),
                receipt: batchResult.receipt,
            };
        }
        if (replay.status === 'executed') {
            return {
                status: 'executed',
                actions: [],
                ...(replay.warning ? { executionWarning: replay.warning } : {}),
                receipt: batchResult.receipt,
            };
        }
        return replay;
    }

    if (batchResult.status === 'cancelled') {
        if (input.signal?.aborted === true) {
            return { status: 'cancelled' };
        }
        revisionInvalidated = !approvedProjectRevision.matchesLive(input.projectRevision);
        if (revisionInvalidated) {
            return { status: 'invalidated', reason: new AiProposalInvalidatedError().message };
        }
        return { status: 'cancelled' };
    }

    if (batchResult.status === 'no-op') {
        return { status: 'no-op' };
    }

    if (batchResult.status === 'ambiguous') {
        return { status: 'ambiguous', reason: batchResult.reason };
    }

    const isCommitted = batchResult.status === 'committed' || batchResult.status === 'committed-with-warning';
    const isExecuted = batchResult.status === 'executed' || batchResult.status === 'executed-with-warning';
    if (!isCommitted && !isExecuted) {
        // A rejection the approval binding's own validator classified as
        // stale-shaped is the project-moved-on event the revision-drift route
        // above settles as invalidated; it carries that same sentence instead
        // of reporting an execution failure.
        const bindingRejection = input.getApprovalBindingRejection?.() ?? null;
        if (
            bindingRejection?.stale === true &&
            batchResult.status === 'rejected' &&
            batchResult.reason === bindingRejection.reason
        ) {
            return { status: 'invalidated', reason: new AiProposalInvalidatedError().message };
        }
        // An incompatible divergence gate is the same project-changed event chat
        // settles as invalidated at confirmation admission; immediate surfaces
        // have no persisted proposal to re-request, so they carry that same
        // sentence instead of reporting an execution failure.
        if (isIncompatibleDivergenceConflict(batchResult)) {
            logger.warn(
                `Immediate command batch settled as invalidated by an incompatible project divergence: ${batchResult.reason}`
            );
            return { status: 'invalidated', reason: new AiProposalInvalidatedError().message };
        }
        return { status: 'failed', reason: batchResult.reason };
    }
    if (!('receipt' in batchResult)) {
        return { status: 'failed', reason: 'Versioned command execution did not return a verified receipt' };
    }

    const actions = batchResult.actions.map(({ action, label }) => ({ actionType: action.type, label }));
    const receipt = batchResult.receipt;
    const commitWarning = batchResult.status === 'committed-with-warning' ? batchResult.warning : undefined;
    const executionWarning = batchResult.status === 'executed-with-warning' ? batchResult.warning : undefined;
    const reportingFailures: string[] = [];

    try {
        recordAiActionGroup({
            prompt: input.prompt,
            groupId: group.groupId,
            executionKind: isExecuted ? 'runtime' : 'project',
            actions: actions.map((entry) => ({
                kind: 'appAction',
                actionType: entry.actionType,
                label: entry.label,
            })),
        });
    } catch (error) {
        reportingFailures.push(`history: ${failureReason(error)}`);
        logger.error(new Error('AI post-commit history reporting failed', { cause: error }));
    }

    try {
        let successSummary = finalizationEvidenceFailure
            ? getProjectCommitFinalizationWarning(finalizationEvidenceFailure)
            : `${input.successVerb ?? 'Executed'}: ${input.prompt}`;
        if (commitWarning) {
            successSummary = `${successSummary}. Committed with follow-up warning: ${commitWarning}`;
        }
        if (executionWarning) {
            successSummary = `${successSummary}. Executed with follow-up warning: ${executionWarning}`;
        }
        successSummary = appendChordNotice(successSummary, input.unplannedChordNotice);
        notifyAiChange(
            successSummary,
            actions.map((entry) => entry.label)
        );
    } catch (error) {
        reportingFailures.push(`notification: ${failureReason(error)}`);
        logger.error(new Error('AI post-commit notification failed', { cause: error }));
    }

    const reportingWarning = reportingFailures.length > 0 ? reportingFailures.join('; ') : undefined;
    if (isExecuted) {
        return {
            status: 'executed',
            actions,
            ...(executionWarning ? { executionWarning } : {}),
            receipt,
            ...(reportingWarning ? { reportingWarning } : {}),
        };
    }
    return {
        status: 'committed',
        actions,
        ...(commitWarning ? { commitWarning } : {}),
        ...(finalizedProjectRevision ? { committedRevision: finalizedProjectRevision } : {}),
        ...(finalizationEvidenceFailure ? { finalizationEvidenceFailure } : {}),
        receipt,
        ...(reportingWarning ? { reportingWarning } : {}),
    };
}
