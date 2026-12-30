import { logger } from '#/infra/logger/appLogger';
import { batchStoreUpdates } from '#/infra/store/createStore';
import { type previewVersionedCommandBatchEnvelope } from '#/modules/Command/useCases';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';

import { AgentRunAtomicPersistenceError } from '../stores/agentRunStore';
import { appendChatMessage, removeChatMessage, updateChatMessage } from '../stores/chatStore';
import {
    type PendingAppActionConfirmation,
    getPendingActionConfirmation,
} from '../stores/pendingActionConfirmationStore';

import { admitBatchPreviewEvidence } from './agentRequestOrchestration/admitBatchPreviewEvidence';
import { composeRePreviewedCard } from './agentRequestOrchestration/composeRePreviewedCard';
import { persistPromptActionConfirmation } from './agentRequestOrchestration/persistPromptActionConfirmation';
import { prepareRefreshedMetricProof } from './agentRequestOrchestration/prepareRefreshedMetricProof';
import { proofRefreshStillCurrent } from './agentRequestOrchestration/proofRefreshStillCurrent';
import { readRePreviewedPlannedLines } from './agentRequestOrchestration/readRePreviewedPlannedLines';
import { reportRePreviewRefusal } from './agentRequestOrchestration/reportRePreviewRefusal';
import { restorePreviewRecipeSource } from './agentRequestOrchestration/restorePreviewRecipeSource';
import { retireSupersededConfirmation } from './agentRequestOrchestration/retireSupersededConfirmation';
import { agentRunLifecycle } from './agentRunLifecycle';
import { approvedProjectRevision } from './approvedProjectRevision';
import { compileAgentRiskApproval } from './compileAgentRiskApproval';
import { describeAgentRunPlanBoundRefusal } from './describeAgentRunPlanBoundRefusal';
import { getProjectContext } from './getProjectContext';
import { metricGoalStateCodec } from './metricGoalStateCodec';
import { type prepareMetricGoalPreview } from './prepareMetricGoalPreview';
import { prepareReproposal } from './reproposePendingChatActions/prepareReproposal';
import { reproposalSupport } from './reproposePendingChatActions/reproposalSupport';
import {
    type ReproposePendingChatActionsInput,
    type ReproposePendingChatActionsResult,
} from './reproposePendingChatActions/types';
import { AgentRunAdmissionError } from './requireAdmittedAgentRun';
import { stopMeasuredPreviewAudition } from './stopMeasuredPreviewAudition';

export type { ReproposePendingChatActionsResult } from './reproposePendingChatActions/types';

const { holdsPreparedStemResources, readReproposalMidiRefusal, TERMINAL_RUN_PHASES } = reproposalSupport;

const SUPERSEDED_REASON = 'Superseded by a re-preview against the current project.';
const SUPERSEDED_MESSAGE = 'This proposal was replaced by a re-preview against the current project.';
const RE_PREVIEW_SUPERSESSION = { reason: SUPERSEDED_REASON, content: SUPERSEDED_MESSAGE };

/** The fresh batch awaits approval; the batch it replaced is cancelled unless it is the same batch. */
function recordReplacementBatch(
    runId: string,
    replacedBatchId: string,
    envelope: Parameters<typeof previewVersionedCommandBatchEnvelope>[0]
): void {
    agentRunLifecycle.recordBatch({
        runId,
        batch: {
            batchId: envelope.batchId,
            commandIds: envelope.commands.map((command) => command.commandId),
            status: 'waiting-for-approval',
            receiptIdentity: null,
        },
    });
    if (envelope.batchId !== replacedBatchId) {
        agentRunLifecycle.updateBatchStatus({ runId, batchId: replacedBatchId, status: 'cancelled' });
    }
}

type PreviewReceipts = Awaited<ReturnType<typeof prepareMetricGoalPreview>>['receipts'];
type PreparedReproposal = Extract<ReturnType<typeof prepareReproposal>, { status: 'prepared' }>;

function admitRefreshedReproposalProof(
    prepared: PreparedReproposal,
    proof: Awaited<ReturnType<typeof prepareMetricGoalPreview>>
) {
    const { confirmation, selectsSubset, refreshed } = prepared;
    const live = getPendingActionConfirmation(confirmation.id);
    const liveRun = agentRunLifecycle.get(confirmation.runId);
    if (
        live === null ||
        liveRun === null ||
        !proofRefreshStillCurrent(live, TERMINAL_RUN_PHASES.has(liveRun.phase), confirmation)
    ) {
        return {
            status: 'rejected' as const,
            reason: 'The proposal changed or stopped while its metric proof was being refreshed.',
        };
    }
    const selectionRefusal = readReproposalMidiRefusal(live);
    if (selectionRefusal !== null) {
        return selectionRefusal;
    }
    const measuredState = restorePreviewRecipeSource(proof.state, confirmation, selectsSubset);
    const approval = compileAgentRiskApproval({
        commandBatch: refreshed.commandBatch,
        requireExplicitApproval: true,
        metricGoalState: JSON.stringify(measuredState),
    });
    const refusal = admitBatchPreviewEvidence(
        liveRun,
        refreshed.currentRevision,
        approval.metricGoalState,
        proof.receipts
    );
    if (refusal !== null) {
        return { status: 'rejected' as const, reason: describeAgentRunPlanBoundRefusal(refusal) };
    }
    return { status: 'admitted' as const, measuredState, approval, previewReceipts: proof.receipts };
}

function preparedStemReproposal(
    prepared: PreparedReproposal
): Parameters<typeof persistPromptActionConfirmation>[0]['preparedStemReplacement'] {
    const { confirmation, refreshed, parsedRefreshed } = prepared;
    if (!holdsPreparedStemResources(confirmation.actions)) {
        return undefined;
    }
    return {
        expectedOriginal: confirmation,
        reason: SUPERSEDED_REASON,
        stillAuthorized: () => {
            const run = agentRunLifecycle.get(confirmation.runId);
            return (
                run?.phase === 'waiting-for-approval' &&
                run.cancellation.requestedAt === null &&
                refreshed.commandBatch.authority.projectId === captureProjectIdentity() &&
                approvedProjectRevision.matchesLive(refreshed.currentRevision)
            );
        },
        commitRun: (planUpdate) => {
            agentRunLifecycle.replaceBatchAtomically({
                planUpdate,
                runId: confirmation.runId,
                replacedBatchId: prepared.parsedOriginal.envelope.batchId,
                expectedCommandIds: prepared.parsedOriginal.envelope.commands.map((command) => command.commandId),
                batch: {
                    batchId: parsedRefreshed.envelope.batchId,
                    commandIds: parsedRefreshed.envelope.commands.map((command) => command.commandId),
                    status: 'waiting-for-approval',
                    receiptIdentity: null,
                },
            });
        },
        onStored: () => {
            updateChatMessage(confirmation.assistantMessageId, {
                pendingActionConfirmationStatus: 'invalidated',
                error: SUPERSEDED_REASON,
                content: SUPERSEDED_MESSAGE,
            });
        },
    };
}

function persistReproposalConfirmation(
    prepared: PreparedReproposal,
    approval: ReturnType<typeof compileAgentRiskApproval>,
    card: ReturnType<typeof composeRePreviewedCard>,
    previewReceipts: PreviewReceipts
): string | null {
    const { confirmation, parsedRefreshed, refreshed, actions, actionLabels, carriedSelection, selectsSubset } =
        prepared;
    const assistantMessageId = `msg-${crypto.randomUUID()}`;
    appendChatMessage({
        id: assistantMessageId,
        role: 'assistant',
        content: card.content,
        timestamp: Date.now(),
        isCommandAction: true,
    });
    let persistedId: string | null;
    try {
        persistedId = persistPromptActionConfirmation({
            runId: confirmation.runId,
            prompt: confirmation.prompt,
            assistantMessageId,
            actions,
            actionLabels,
            commandEnvelopes: refreshed.commandEnvelopes,
            commandBatch: refreshed.commandBatch,
            agentApproval: approval,
            metricGoalState: approval.metricGoalState ?? undefined,
            affectedIds: [...carriedSelection.affectedIds],
            protectedUnchanged: confirmation.protectedUnchanged,
            // Rebinding here (`rebindToCurrentProject`) reuses the original resolved target ids embedded
            // in the working batch's commands rather than re-resolving any `match` selector, so this
            // re-preview is itself a point where a selector could go stale unnoticed; `revalidateApprovedMatchSelectors`
            // above already replayed the filtered set (subset-covered only) against the live project and
            // rejected before persisting anything if any selector no longer resolves the same targets. What
            // survives that check is carried forward so a later `resolveConfirmationAdmission`
            // changed-revision re-resolution keeps guarding a reproposed confirmation the same way it
            // guards a first-proposed one.
            matchSelectorPredicates: carriedSelection.matchSelectorPredicates,
            // A subset no longer says which recipe built what it keeps, so it claims none: provenance is
            // carried only for the whole proposal, never guessed for a part of it.
            adoptedRecipes: selectsSubset ? undefined : confirmation.approvalSnapshot.adoptedRecipes,
            // Persistence binds it to this batch's digest and revision, as it binds a first proposal's.
            measuredPreview: card.measuredPreview,
            previewReceipts,
            vibeValueChoice: selectsSubset ? undefined : confirmation.approvalSnapshot.vibeValueChoice,
            // A brief card is one action, so only the whole proposal keeps the lines.
            plannedRunLines: readRePreviewedPlannedLines(confirmation, selectsSubset),
            // The offered readings stay bound to the original revision's goals, so a re-preview offers none to choose;
            // the lines above list them without promising a choice.
            briefReadings: undefined,
            keptDirectionActionIndexes: prepared.keptDirectionActionIndexes,
            workflowCapabilityId: confirmation.approvalSnapshot.workflowCapabilityId,
            // A re-preview replaces one batch of a schedule with the same batch, so it keeps its place.
            batchPosition: confirmation.approvalSnapshot.batchPosition,
            protectionFacts: confirmation.approvalSnapshot.protectionFacts,
            executionMode: confirmation.executionMode,
            group: {
                groupId: confirmation.groupId ?? parsedRefreshed.envelope.batchId,
                groupLabel: confirmation.groupLabel ?? confirmation.prompt,
            },
            projectRevision: refreshed.currentRevision,
            parsedCommandBatch: parsedRefreshed,
            content: card.content,
            supersedes: confirmation.id,
            preparedStemReplacement: preparedStemReproposal(prepared),
        });
    } catch (error) {
        removeChatMessage(assistantMessageId);
        throw error;
    }
    if (persistedId === null) {
        // The refusal is reported as one line; the replacement card never existed.
        removeChatMessage(assistantMessageId);
    }
    return persistedId;
}

/**
 * Replace a stale or partially accepted proposal with a fresh one bound to the current
 * revision. The run stays alive: the superseded proposal is invalidated and its prepared
 * resources discarded, but nothing cancels the run the musician is still steering.
 */
async function reproposeWithoutReporting(
    input: ReproposePendingChatActionsInput
): Promise<ReproposePendingChatActionsResult> {
    void stopMeasuredPreviewAudition({ confirmationId: input.confirmationId });
    const prepared = prepareReproposal(input);
    if (prepared.status !== 'prepared') {
        return prepared;
    }
    const { confirmation, parsedOriginal, includedOriginalCommandIds, selectsSubset, parsedRefreshed, refreshed } =
        prepared;
    let approval = prepared.approval;
    let previewReceipts: PreviewReceipts = [];

    const goalState = metricGoalStateCodec(approval.metricGoalState);
    let measuredState: typeof goalState = null;
    const context = getProjectContext();
    if (goalState !== null && !goalState.authorities.every((authority) => authority.kind === 'literal')) {
        const measured = await prepareRefreshedMetricProof(
            prepared,
            selectsSubset ? { ...goalState, proofs: [] } : goalState,
            context
        );
        if (measured.status !== 'measured') {
            return measured;
        }
        const admission = admitRefreshedReproposalProof(prepared, measured.proof);
        if (admission.status !== 'admitted') {
            return admission;
        }
        measuredState = admission.measuredState;
        approval = admission.approval;
        previewReceipts = admission.previewReceipts;
    }
    const card = composeRePreviewedCard({
        confirmation,
        actions: prepared.actions,
        keptDirectionActionIndexes: prepared.keptDirectionActionIndexes,
        context,
        commandBatch: refreshed.commandBatch,
        envelope: parsedRefreshed.envelope,
        measuredState,
        selectsSubset,
    });
    let reproposedConfirmationId: string | null;
    if (holdsPreparedStemResources(confirmation.actions)) {
        reproposedConfirmationId = batchStoreUpdates(() =>
            persistReproposalConfirmation(prepared, approval, card, previewReceipts)
        );
    } else {
        reproposedConfirmationId = persistReproposalConfirmation(prepared, approval, card, previewReceipts);
    }
    if (!reproposedConfirmationId) {
        return {
            status: 'rejected',
            reason: holdsPreparedStemResources(confirmation.actions)
                ? 'This proposal or its prepared stem resources are no longer available for re-preview.'
                : 'Prepared action resources exceed the live confirmation limit.',
        };
    }

    if (!holdsPreparedStemResources(confirmation.actions)) {
        await retireSupersededConfirmation(confirmation, reproposedConfirmationId, RE_PREVIEW_SUPERSESSION);
        recordReplacementBatch(confirmation.runId, parsedOriginal.envelope.batchId, parsedRefreshed.envelope);
    }

    return {
        status: 'reproposed',
        confirmationId: reproposedConfirmationId,
        supersededConfirmationId: confirmation.id,
        includedIntentGroupIds: [...includedOriginalCommandIds],
    };
}

/** Re-preview a proposal, saying in the chat why when it cannot be replaced. */
export async function reproposePendingChatActions(
    input: ReproposePendingChatActionsInput
): Promise<ReproposePendingChatActionsResult> {
    let result: ReproposePendingChatActionsResult;
    try {
        result = await reproposeWithoutReporting(input);
    } catch (error) {
        const original = getPendingActionConfirmation(input.confirmationId);
        if (
            error instanceof AgentRunAdmissionError &&
            error.refusal.reason === 'collection-bound' &&
            original !== null &&
            holdsPreparedStemResources(original.actions)
        ) {
            result = { status: 'rejected', reason: describeAgentRunPlanBoundRefusal(error.refusal) };
        } else if (error instanceof AgentRunAtomicPersistenceError) {
            logger.error(new Error('Prepared stem re-preview could not save its approval batch', { cause: error }));
            result = {
                status: 'rejected',
                reason: 'The re-preview could not be saved locally. The original proposal is still available.',
            };
        } else {
            throw error;
        }
    }
    reportRePreviewRefusal(result);
    return result;
}
