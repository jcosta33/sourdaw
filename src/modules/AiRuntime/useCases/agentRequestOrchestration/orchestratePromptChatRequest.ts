import { logger } from '#/infra/logger/appLogger';
import {
    captureProjectIdentity,
    captureProjectRevision,
    settlePendingProjectWritesAndCaptureRevision,
} from '#/modules/CrdtDocument/useCases';

import { AiProposalInvalidatedError } from '../../errors/AiProposalInvalidatedError';
import { isAiRuntimeConfigurationChangedError } from '../../errors/AiRuntimeConfigurationChangedError';
import { createAiRuntimeError } from '../../errors/AiRuntimeError';
import { type AgentExecutionMode, type AgentTrustCeiling } from '../../models/AgentExecutionMode';
import { type AgentRunCreationRefusalReason, describeAgentRunCreationRefusal } from '../../models/AgentResourceLimits';
import {
    AGENT_RUN_TERMINAL_PHASES,
    type AgentRunBudgets,
    type AgentRunDecisionResume,
    type AgentRunWorkLease,
} from '../../models/AgentRun';
import { type ApplicationToolReceipt } from '../../models/ApplicationOwnedTool';
import { type AiBackendPreference, type RunnableAiBackend } from '../../models/LlmOrchestrationTypes';
import { type ModelProviderName } from '../../models/ModelProviderProtocol';
import { type AnswerSuggestion, type PlanningOutcome } from '../../models/PlanningOutcome';
import { guardReadonlyPlanningResult } from '../../models/PlanningProfile';
import { getCloudProviderInfo } from '../../repositories/cloudLlm/getCloudProviderInfo';
import { getActiveModelId } from '../../repositories/webLlm/getActiveModelId';
import {
    appendChatMessage,
    removeChatMessage,
    setActiveAborter,
    setChatGenerating,
    updateChatMessage,
} from '../../stores/chatStore';
import { describePlanningOutcome } from '../../transformers/describePlanningOutcome';
import { describePlanningRejection } from '../../transformers/describePlanningRejection';
import { normalizeAgentFailure } from '../agentErrorAndSaga';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { agentRunWorkLease } from '../agentRunWorkLease';
import { agentWorkBudget } from '../agentWorkBudget';
import { appendUserChatMessage } from '../appendUserChatMessage';
import { agentRunCancellation } from '../cancelAgentRun';
import { formatEmptyBatchNotice } from '../formatEmptyBatchNotice';
import { getAgentExecutionModeFailure } from '../getAgentExecutionModeFailure';
import { getProjectContext } from '../getProjectContext';
import { type MeasurementUnitProgress } from '../measureProjectUnit';
import { planPromptActions } from '../planPromptActions';
import { unionProposalProtectionFacts } from '../proposalShape/proposalGroundingBasis';
import { readChatThreadContext } from '../readChatThreadContext';
import { readPendingCreation } from '../readPendingCreation';
import { readPendingCreationRows } from '../readPendingCreationRows';
import { readUnplannedChordMentionNotice } from '../readUnplannedChordMentionNotice';
import { recordAgentProviderUsage } from '../recordAgentProviderUsage';
import { settledProjectContentMatches } from '../settledProjectContentMatches';
import { preparedStemImportResources } from '../stemImport/registerPreparedStemImportResources';

import { readPromptFailureContent } from './agentPromptFailureContent';
import { appendAnswerChatMessages } from './appendAnswerChatMessages';
import { describeChatConfirmation } from './describeChatConfirmation';
import { describeInitialMeasurementProgress } from './describeInitialMeasurementProgress';
import { executeImmediatePromptCommand } from './executeImmediatePromptCommand';
import { executePromptCommandPreview } from './executePromptCommandPreview';
import { materializePromptCommandPlan } from './materializePromptCommandPlan';
import { measureAdoptedRecipeProposal } from './measureAdoptedRecipeProposal';
import { persistPromptActionConfirmation } from './persistPromptActionConfirmation';
import { proposeNextScheduledBatch } from './proposeNextScheduledBatch';
import { readAdoptedRecipeMetricState } from './readAdoptedRecipeMetricState';
import { readConfirmationMeasurement } from './readConfirmationMeasurement';
import { recordApplicationToolOnlyPlan } from './recordApplicationToolOnlyPlan';
import { recordFailedToolLoopEvidence } from './recordFailedToolLoopEvidence';
import { revertThreadCommit } from './revertThreadCommit';
import { AGENT_RUN_STALE_COMPLETION_WARNING, settleAgentRunWorkLeaseSafely } from './settleAgentRunWorkLeaseSafely';
import { refinedProposalSupersession } from './supersedeRefinedProposal';

type PromptChatRequestOptions = {
    mode?: AgentExecutionMode;
    trustCeiling?: AgentTrustCeiling;
    budgets?: AgentRunBudgets;
    scope?: AgentRunDecisionResume['scope'];
    grants?: AgentRunDecisionResume['grants'];
    resume?: AgentRunDecisionResume;
    onResumedRunAdmitted?: (runId: string) => void;
    onResumedPlanAccepted?: () => void;
    /** An earlier answer's suggestion the user asked to see proposed; the planner compiles it without a provider. */
    suggestion?: AnswerSuggestion;
};

type PromptChatRequestInput = {
    userText: string;
    requestedRoute: AiBackendPreference;
    backend: RunnableAiBackend | 'none';
    interactionMode: AgentExecutionMode;
    options: PromptChatRequestOptions | undefined;
};

type AgentApplyReceipt = NonNullable<Awaited<ReturnType<typeof executeImmediatePromptCommand>>>;

type PromptPlanResult = Awaited<ReturnType<typeof planPromptActions>>['result'];

type PromptRequestAdmission = {
    runId: string;
    planningReceiptIdentity: string;
    planningLease: AgentRunWorkLease;
    providerPlanning: boolean;
};

type PromptRequestAdmissionResult =
    | { status: 'admitted'; admission: PromptRequestAdmission }
    | { status: 'hard-limit-reached'; reason: AgentRunCreationRefusalReason };

type PromptRequestState = {
    assistantMessageId: string | null;
    planningLeaseSettled: boolean;
    commandExecutionSettlementWarning: string | null;
};

function getBackendModelId(backend: RunnableAiBackend): string {
    return backend === 'cloud' ? (getCloudProviderInfo()?.model ?? 'cloud') : getActiveModelId();
}

function getModelProviderName(backend: RunnableAiBackend): ModelProviderName {
    return backend === 'webllm' ? backend : (getCloudProviderInfo()?.provider ?? 'openai-compatible');
}

function getProviderBudgetCategory(backend: RunnableAiBackend): string {
    return backend === 'cloud' ? 'remoteTokens' : 'localAnalysis';
}

function tryRecordTerminalFailure(input: Parameters<typeof agentRunLifecycle.recordError>[0]): void {
    try {
        agentRunLifecycle.recordError(input);
    } catch {
        // The user-visible failure remains authoritative when its recovery record cannot persist.
    }
}

/** Ends the request when its adopted proposal was stopped or refused while measured; true when nothing is to be persisted. */
function settleUnpersistedAdoptedMeasurement(input: {
    runId: string;
    batchId: string;
    targetIds: string[];
    assistantMessageId: string;
    measurement: Awaited<ReturnType<typeof measureAdoptedRecipeProposal>>;
}): boolean {
    const { runId, batchId, targetIds, assistantMessageId, measurement } = input;
    if (measurement.status === 'stopped') {
        updateChatMessage(assistantMessageId, {
            pendingActionConfirmationStatus: 'cancelled',
            content: 'Cancelled preparation of the proposal.',
        });
        return true;
    }
    if (measurement.status === 'refused') {
        // A plan-bound refusal is no budget being hit: the batch fails and the run records a conflict, as a refused scheduled batch does.
        agentRunLifecycle.updateBatchStatus({ runId, batchId, status: 'failed' });
        tryRecordTerminalFailure({
            runId,
            error: normalizeAgentFailure({
                category: 'conflict',
                source: 'command-execution',
                related: { targetIds },
                knownDomain: true,
            }),
            terminal: true,
        });
        updateChatMessage(assistantMessageId, {
            content: `Command not executed: ${measurement.reason}`,
            error: measurement.reason,
        });
        return true;
    }
    return false;
}

function admitPromptRequest(input: PromptChatRequestInput): PromptRequestAdmissionResult {
    const runId = `agent-run-${crypto.randomUUID()}`;
    const created = agentRunLifecycle.create({
        runId,
        request: input.userText,
        mode: input.interactionMode,
        createdRevision: settlePendingProjectWritesAndCaptureRevision(),
        requestedRoute: input.requestedRoute,
        selectedRouteId:
            input.backend === 'none'
                ? undefined
                : `${input.backend}:${getModelProviderName(input.backend)}:${getBackendModelId(input.backend)}`,
        scope: input.options?.scope,
        grants: input.options?.grants,
        budgets: input.options?.budgets,
        resume: input.options?.resume,
    });
    if (created.status === 'hard-limit-reached') {
        return { status: 'hard-limit-reached', reason: created.reason };
    }
    agentRunLifecycle.transitionPhase({ runId, phase: 'planning' });
    const providerPlanning = input.backend !== 'none';
    const planningReceiptIdentity = providerPlanning ? `provider:${input.backend}:${runId}` : `local-planning:${runId}`;
    const planningLeaseResult = agentRunWorkLease.claim({
        runId,
        workId: providerPlanning ? 'provider-planning' : 'local-planning',
        ownerKind: providerPlanning ? 'provider' : 'analysis',
        cleanupOwner: providerPlanning ? 'provider-adapter' : 'prompt-planner',
        idempotencyKey: planningReceiptIdentity,
        receiptIdentity: planningReceiptIdentity,
        idempotent: false,
        retriable: true,
    });
    if (planningLeaseResult.status !== 'claimed') {
        const workKind = providerPlanning ? 'provider' : 'local planning';
        throw new Error(`Agent ${workKind} work could not be claimed: ${planningLeaseResult.status}`);
    }
    try {
        input.options?.onResumedRunAdmitted?.(runId);
    } catch (error) {
        settleAgentRunWorkLeaseSafely({
            lease: planningLeaseResult.lease,
            terminalState: 'failed',
            evidence: 'none',
            settle: agentRunWorkLease.settle,
            reportFailure: (settlementError) =>
                logger.error(
                    new Error(
                        providerPlanning
                            ? 'Resumed provider work lease settlement failed'
                            : 'Resumed local planning work lease settlement failed',
                        { cause: settlementError }
                    )
                ),
        });
        try {
            agentRunLifecycle.transitionPhase({ runId, phase: 'failed' });
        } catch (lifecycleError) {
            logger.error(new Error('Resumed agent run lifecycle persistence failed', { cause: lifecycleError }));
        }
        throw error;
    }
    return {
        status: 'admitted',
        admission: {
            runId,
            planningReceiptIdentity,
            planningLease: planningLeaseResult.lease,
            providerPlanning,
        },
    };
}

function appendPlanRetentionWarning(userText: string, warning: string): void {
    appendUserChatMessage({
        id: `msg-${crypto.randomUUID()}`,
        role: 'user',
        content: userText,
        timestamp: Date.now(),
        isCommandAction: true,
    });
    appendChatMessage({
        id: `msg-${crypto.randomUUID()}`,
        role: 'assistant',
        content: `Command plan was not retained. ${warning}`,
        timestamp: Date.now(),
        error: warning,
        isCommandAction: true,
    });
}

/**
 * One chat line that reports a vibe run's initial renders while planning measures them, with Stop
 * for the run. It is removed once planning returns, so the thread then reads request and card as
 * it always did.
 */
function trackInitialMeasurementProgress(runId: string) {
    const messageId = `msg-${crypto.randomUUID()}`;
    let context: ReturnType<typeof getProjectContext> | null = null;
    return {
        report(progress: MeasurementUnitProgress): void {
            if (context !== null) {
                updateChatMessage(messageId, { content: describeInitialMeasurementProgress(context, progress) });
                return;
            }
            context = getProjectContext();
            appendChatMessage({
                id: messageId,
                role: 'assistant',
                content: describeInitialMeasurementProgress(context, progress),
                timestamp: Date.now(),
                isCommandAction: true,
                stoppableRunId: runId,
            });
        },
        clear(): void {
            removeChatMessage(messageId);
        },
    };
}

function settleCompletedPlanning(input: PromptRequestAdmission, userText: string): boolean {
    const settlement = settleAgentRunWorkLeaseSafely({
        lease: input.planningLease,
        terminalState: 'completed',
        evidence: 'none',
        settle: agentRunWorkLease.settle,
        reportFailure: (settlementError) =>
            logger.error(
                new Error(
                    input.providerPlanning
                        ? 'Completed provider planning work lease settlement failed'
                        : 'Completed local planning work lease settlement failed',
                    {
                        cause: settlementError,
                    }
                )
            ),
    });
    if (settlement.accepted && settlement.warning === null) {
        return true;
    }
    appendPlanRetentionWarning(userText, settlement.warning ?? AGENT_RUN_STALE_COMPLETION_WARNING);
    return false;
}

function getBatchPosition(
    batchSchedule: PromptPlanResult['batchSchedule']
): { index: number; total: number } | undefined {
    if (batchSchedule === undefined) {
        return undefined;
    }
    return { index: batchSchedule.position, total: batchSchedule.total };
}

/** Successive batches each commit before the next is proposed, so only committing modes can run them. */
function runsScheduledBatches(request: PromptChatRequestInput): boolean {
    return request.interactionMode === 'apply' || request.interactionMode === 'macro';
}

/**
 * Only apply and macro runs put a batch to the user for approval. A refinement replaces the pending
 * card with one, so preview, which never commits, and plan, which persists no batch, refuse it.
 */
function proposesForApproval(request: PromptChatRequestInput): boolean {
    return request.interactionMode === 'apply' || request.interactionMode === 'macro';
}

/**
 * A preview or plan of a request that spans several batches could show only its first batch, which
 * would read as the whole change, so the run refuses it instead.
 */
async function refuseScheduledPlanInMode(
    request: PromptChatRequestInput,
    admission: PromptRequestAdmission,
    batchCount: number,
    actions: PromptPlanResult['actions']
): Promise<void> {
    await refusePlannedRequest(
        request,
        admission,
        `This request runs as ${String(batchCount)} successive batches, which only apply mode can run one approval at a time.`,
        'authorization',
        actions
    );
}

/** Before confirmation owns them, prepared import stems still belong to their planning run. */
async function discardUntransferredPreparedStems(runId: string, actions: PromptPlanResult['actions']): Promise<void> {
    const stems = actions.flatMap((action) => (action.type === 'importStemSet' ? action.payload.stems : []));
    if (stems.length > 0) {
        await preparedStemImportResources.discard({ runId, stems });
    }
}

/** Ends the run on a plan it will not carry out and tells the user why, beside their request. */
async function refusePlannedRequest(
    request: PromptChatRequestInput,
    admission: PromptRequestAdmission,
    reason: string,
    category: 'authorization' | 'conflict' | 'resolution',
    actions: PromptPlanResult['actions']
): Promise<void> {
    await discardUntransferredPreparedStems(admission.runId, actions);
    tryRecordTerminalFailure({
        runId: admission.runId,
        error: normalizeAgentFailure({ category, source: 'provider-planning', knownDomain: true }),
        terminal: true,
    });
    appendUserChatMessage({
        id: `msg-${crypto.randomUUID()}`,
        role: 'user',
        content: request.userText,
        timestamp: Date.now(),
    });
    appendChatMessage({
        id: `msg-${crypto.randomUUID()}`,
        role: 'assistant',
        content: `Command not executed: ${describePlanningRejection(reason)}`,
        timestamp: Date.now(),
        error: reason,
    });
}

type RefinementAdmission =
    | { status: 'refused'; reason: string; category: 'authorization' | 'conflict' }
    | Extract<ReturnType<typeof refinedProposalSupersession.admit>, { status: 'admitted' }>
    | { status: 'none' };

function checkPendingCreations(
    confirmation: Extract<RefinementAdmission, { status: 'admitted' }>['confirmation'],
    result: PromptPlanResult
): RefinementAdmission | null {
    const { removePendingCreations, actions } = result;
    const rows = readPendingCreationRows(confirmation.approvalSnapshot);
    const removed = new Set(removePendingCreations ?? []);
    if (
        removed.size !== (removePendingCreations?.length ?? 0) ||
        [...removed].some((id) => !rows.some((row) => row.commandId === id))
    ) {
        return {
            status: 'refused',
            reason: 'The selected pending creation cannot be removed from this proposal.',
            category: 'conflict',
        };
    }
    const remaining = actions.flatMap((action) => {
        const creation = readPendingCreation(action.type, action.payload);
        return creation === null ? [] : [JSON.stringify(creation)];
    });
    for (const row of rows) {
        if (removed.has(row.commandId)) {
            continue;
        }
        const index = remaining.indexOf(JSON.stringify(row.creation));
        if (index === -1) {
            return {
                status: 'refused',
                reason: `The pending creation "${row.creation.name}" is missing from the replacement.`,
                category: 'conflict',
            };
        }
        remaining.splice(index, 1);
    }
    return null;
}

/**
 * Whether a plan that refines the pending card may replace it. The card is read here rather than
 * from the thread the plan was made from, and nothing between this read and the replacement's
 * persistence awaits, so the card cannot settle in between: confirmed, cancelled, re-previewed or
 * left behind by a project switch while the planner ran, it is refused and the run ends with that
 * reason instead of leaving a second applicable card for the same change.
 */
function admitRefinement(request: PromptChatRequestInput, result: PromptPlanResult): RefinementAdmission {
    const { refines, removePendingCreations } = result;
    if (refines === undefined) {
        if (removePendingCreations !== undefined) {
            return {
                status: 'refused',
                reason: 'Removing a pending creation requires a refinement.',
                category: 'conflict',
            };
        }
        return { status: 'none' };
    }
    if (!proposesForApproval(request)) {
        return {
            status: 'refused',
            reason: `Refining a pending proposal replaces it with a new one for approval, which ${request.interactionMode} mode never proposes.`,
            category: 'authorization',
        };
    }
    const refined = refinedProposalSupersession.admit(refines);
    if (refined.status === 'refused') {
        return { status: 'refused', reason: refined.reason, category: 'conflict' };
    }
    const refusal = checkPendingCreations(refined.confirmation, result);
    if (refusal !== null) {
        return refusal;
    }
    return refined;
}

/**
 * A brief card is only ever a proposal the user confirms, so a mode that previews or plans without
 * proposing refuses it, as it refuses a refinement. `null` admits the plan.
 */
function admitBriefWrite(request: PromptChatRequestInput, actions: PromptPlanResult['actions']): string | null {
    if (proposesForApproval(request) || !actions.some((action) => action.type === 'setProductionBrief')) {
        return null;
    }
    return `Writing the production brief proposes it for approval, which ${request.interactionMode} mode never proposes.`;
}

/**
 * An answer completes its run the same way on a first turn and on a decision resume: the receipts
 * it read are recorded, a resumed decision counts as settled by the replacement attempt, and the
 * reply is an ordinary assistant message.
 */
async function completeAnsweredRun(input: {
    request: PromptChatRequestInput;
    admission: PromptRequestAdmission;
    aborter: AbortController;
    receipts: readonly ApplicationToolReceipt[];
    projectRevision: string;
    outcome: Extract<PlanningOutcome, { kind: 'answer' }>;
}): Promise<void> {
    const { request, admission, aborter, receipts, projectRevision, outcome } = input;
    recordApplicationToolOnlyPlan({ runId: admission.runId, revision: projectRevision, receipts });
    if (aborter.signal.aborted) {
        await agentRunCancellation.cancel({
            runId: admission.runId,
            reason: 'User cancelled the run before planning completed.',
        });
        return;
    }
    if (!settledProjectContentMatches(projectRevision)) {
        throw new AiProposalInvalidatedError();
    }
    request.options?.onResumedPlanAccepted?.();
    if (aborter.signal.aborted) {
        await agentRunCancellation.cancel({
            runId: admission.runId,
            reason: 'User cancelled the run before planning completed.',
        });
        return;
    }
    const run = agentRunLifecycle.get(admission.runId);
    if (
        !run ||
        AGENT_RUN_TERMINAL_PHASES.has(run.phase) ||
        run.cancellation.generation !== admission.planningLease.cancellationGeneration
    ) {
        return;
    }
    if (!settledProjectContentMatches(projectRevision)) {
        throw new AiProposalInvalidatedError();
    }
    agentRunLifecycle.transitionPhase({ runId: admission.runId, phase: 'completed' });
    appendAnswerChatMessages(request.userText, outcome, {
        projectIdentity: captureProjectIdentity(),
        projectRevision,
    });
}

/**
 * Undoes the thread's last commit as one group. Undoing changes the project, so only a mode and
 * trust ceiling that may commit a reversible change run it; the undo itself is reversible by redo.
 */
async function completeRevertedRun(input: {
    request: PromptChatRequestInput;
    admission: PromptRequestAdmission;
    aborter: AbortController;
    releaseStop: () => void;
    state: PromptRequestState;
    outcome: Extract<PlanningOutcome, { kind: 'revert' }>;
}): Promise<void> {
    const { request, admission, aborter, state, outcome } = input;
    const authorityFailure = getAgentExecutionModeFailure({
        mode: request.interactionMode,
        operation: 'commit',
        requiredTrustMode: 'apply-reversible',
        trustCeiling: request.options?.trustCeiling ?? 'destructive-commit',
    });
    if (authorityFailure !== null) {
        await refusePlannedRequest(
            request,
            admission,
            `Undoing the last committed change changes the project: ${authorityFailure}.`,
            'authorization',
            []
        );
        return;
    }
    if (aborter.signal.aborted) {
        await agentRunCancellation.cancel({
            runId: admission.runId,
            reason: 'User cancelled the run before planning completed.',
        });
        return;
    }
    // The group replay takes no signal and writes whole or not at all, so from here a Stop could only
    // cancel the run beneath an undo that still lands, leaving the run and reply untrue to it.
    input.releaseStop();
    const runIsLive = () => {
        const run = agentRunLifecycle.get(admission.runId);
        return run !== null && !AGENT_RUN_TERMINAL_PHASES.has(run.phase);
    };
    appendUserChatMessage({
        id: `msg-${crypto.randomUUID()}`,
        role: 'user',
        content: request.userText,
        timestamp: Date.now(),
        isCommandAction: true,
    });
    const assistantMessageId = `msg-${crypto.randomUUID()}`;
    state.assistantMessageId = assistantMessageId;
    appendChatMessage({
        id: assistantMessageId,
        role: 'assistant',
        content: 'Undoing the last committed change...',
        timestamp: Date.now(),
        isCommandAction: true,
    });
    // A cancel from elsewhere (the run's own Cancel, a project switch) still reaches the run: the
    // replay asks whether it is live as its last check before it writes, so one cancelled first writes
    // nothing, and one cancelled after leaves an undo the run must record as its committed work.
    const reverted = await revertThreadCommit(outcome.revertGroupId, runIsLive);
    if (reverted.status === 'refused' && !runIsLive()) {
        updateChatMessage(assistantMessageId, {
            content: 'Undo cancelled before it wrote anything. Nothing was undone.',
        });
        return;
    }
    if (reverted.status === 'refused') {
        tryRecordTerminalFailure({
            runId: admission.runId,
            error: normalizeAgentFailure({ category: 'conflict', source: 'provider-planning', knownDomain: true }),
            terminal: true,
        });
        updateChatMessage(assistantMessageId, {
            content: `Command not executed: ${reverted.reason}`,
            error: reverted.reason,
        });
        return;
    }
    // A run cancelled while the replay wrote has still committed it, so it ends partially completed.
    agentRunLifecycle.recordCommittedWork({
        runId: admission.runId,
        workId: `revert:${outcome.revertGroupId}`,
        receiptIdentity: `revert:${admission.runId}:${outcome.revertGroupId}`,
        committedRevision: captureProjectRevision(),
        completesRun: runIsLive(),
    });
    const undone = `Undid the last committed change:\n\n${reverted.labels.map((label) => `- ${label}`).join('\n')}`;
    updateChatMessage(assistantMessageId, {
        content: reverted.warning === null ? undone : `${undone}\n\nWarning: ${reverted.warning}`,
    });
    try {
        request.options?.onResumedPlanAccepted?.();
    } catch (error) {
        // The undo already landed and is recorded, so a decision that cannot be selected must not fail its run.
        logger.error(new Error('Resumed undo landed but its decision could not be selected', { cause: error }));
    }
}

async function dispatchPromptPlan(input: {
    request: PromptChatRequestInput;
    admission: PromptRequestAdmission;
    aborter: AbortController;
    /** Lets go of the chat's Stop, so a later Stop cancels nothing this request owns. */
    releaseStop: () => void;
    state: PromptRequestState;
    context: Awaited<ReturnType<typeof planPromptActions>>['context'];
    result: Awaited<ReturnType<typeof planPromptActions>>['result'];
    projectRevision: string;
}): Promise<AgentApplyReceipt | undefined> {
    const { request, admission, aborter, state, context, projectRevision } = input;
    const result = request.interactionMode === 'explain' ? guardReadonlyPlanningResult(input.result) : input.result;
    // The outcome kind is read before the actions: an answer says the run changes nothing, so no
    // batch that arrived beside it may run.
    if (result.planningOutcome?.kind === 'answer') {
        await completeAnsweredRun({
            request,
            admission,
            aborter,
            receipts: result.applicationToolReceipts ?? [],
            projectRevision,
            outcome: result.planningOutcome,
        });
        return undefined;
    }
    if (request.interactionMode === 'explain') {
        recordApplicationToolOnlyPlan({
            runId: admission.runId,
            revision: projectRevision,
            receipts: result.applicationToolReceipts ?? [],
        });
        if (aborter.signal.aborted) {
            await agentRunCancellation.cancel({
                runId: admission.runId,
                reason: 'User cancelled the run before planning completed.',
            });
            return undefined;
        }
        if (result.rejectionReason) {
            await refusePlannedRequest(request, admission, result.rejectionReason, 'resolution', []);
            return undefined;
        }
        agentRunLifecycle.transitionPhase({ runId: admission.runId, phase: 'completed' });
        appendUserChatMessage({
            id: `msg-${crypto.randomUUID()}`,
            role: 'user',
            content: request.userText,
            timestamp: Date.now(),
        });
        const reason = describePlanningOutcome(result.planningOutcome) ?? 'Explain did not return an answer.';
        appendChatMessage({
            id: `msg-${crypto.randomUUID()}`,
            role: 'assistant',
            content: reason,
            timestamp: Date.now(),
            error: reason,
        });
        return undefined;
    }
    // An undo of the last commit carries no batch, so it is read before the action list too.
    if (result.planningOutcome?.kind === 'revert') {
        await completeRevertedRun({
            request,
            admission,
            aborter,
            releaseStop: input.releaseStop,
            state,
            outcome: result.planningOutcome,
        });
        return undefined;
    }
    // Only the Prompt Bar asks the planner for a hand-off; reaching here means a planner defect, never no match.
    if (result.planningOutcome?.kind === 'chat-hand-off') {
        throw new Error('The chat planned its own request as a hand-off to the chat.');
    }
    if (request.options?.resume && result.actions.length === 0) {
        throw new Error('The replacement provider returned no plan for the selected decision interpretation.');
    }
    if (result.actions.length === 0) {
        recordApplicationToolOnlyPlan({
            runId: admission.runId,
            revision: projectRevision,
            receipts: result.applicationToolReceipts ?? [],
        });
    }
    if (aborter.signal.aborted) {
        await agentRunCancellation.cancel({
            runId: admission.runId,
            reason: 'User cancelled the run before planning completed.',
        });
        return undefined;
    }
    // A vibe run rides a production brief, which these modes refuse on its own below.
    if (
        result.actions.length > 0 &&
        result.batchSchedule !== undefined &&
        result.batchSchedule.kind !== 'vibe-run' &&
        !runsScheduledBatches(request)
    ) {
        await refuseScheduledPlanInMode(request, admission, result.batchSchedule.total, result.actions);
        return undefined;
    }
    const refinement = result.actions.length > 0 ? admitRefinement(request, result) : null;
    if (refinement?.status === 'refused') {
        await refusePlannedRequest(request, admission, refinement.reason, refinement.category, result.actions);
        return undefined;
    }
    const briefRefusal = admitBriefWrite(request, result.actions);
    if (briefRefusal !== null) {
        await refusePlannedRequest(request, admission, briefRefusal, 'authorization', result.actions);
        return undefined;
    }
    if (result.actions.length > 0) {
        appendUserChatMessage({
            id: `msg-${crypto.randomUUID()}`,
            role: 'user',
            content: request.userText,
            timestamp: Date.now(),
            isCommandAction: true,
        });
        const assistantMessageId = `msg-${crypto.randomUUID()}`;
        state.assistantMessageId = assistantMessageId;
        appendChatMessage({
            id: assistantMessageId,
            role: 'assistant',
            content: 'Executing...',
            timestamp: Date.now(),
            isCommandAction: true,
            agentRunId: admission.runId,
            projectId: captureProjectIdentity(),
        });
        // A refinement's own text rarely restates what the chain protects, so the card it replaces
        // and the basis it inherited carry those protections into its scope, preflight and card.
        const refinedCardProtections =
            refinement?.status === 'admitted' ? refinement.confirmation.protectedUnchanged : [];
        const confirmationDescription = describeChatConfirmation({
            result,
            context,
            prompt: request.userText,
            refinedCardProtections,
        });
        const protectionFacts = unionProposalProtectionFacts(
            result.protectionFacts ?? { protectedUnchanged: [], protectedControls: [] },
            refinement?.status === 'admitted'
                ? (refinement.confirmation.approvalSnapshot.protectionFacts ?? {
                      protectedUnchanged: [],
                      protectedControls: [],
                  })
                : { protectedUnchanged: [], protectedControls: [] },
            { protectedUnchanged: confirmationDescription.protectedUnchanged, protectedControls: [] }
        );
        const materializedPlan = materializePromptCommandPlan({
            userText: request.userText,
            runId: admission.runId,
            assistantMessageId,
            interactionMode: request.interactionMode,
            trustCeiling: request.options?.trustCeiling,
            resume: request.options?.resume,
            onResumedPlanAccepted: request.options?.onResumedPlanAccepted,
            projectRevision,
            context,
            result,
            actionLabels: confirmationDescription.actionLabels,
            protectedTargetIds: confirmationDescription.protectedUnchanged.map((item) => item.id),
        });
        if (materializedPlan.status === 'terminal') {
            await materializedPlan.completion;
            return undefined;
        }
        const { commandGroup, compiledActionExecution, parsedCommandBatch } = materializedPlan;
        const { commandEnvelopes, commandBatch } = compiledActionExecution;
        if (request.interactionMode === 'preview') {
            await executePromptCommandPreview({
                runId: admission.runId,
                assistantMessageId,
                actions: result.actions,
                actionLabels: confirmationDescription.actionLabels,
                abortController: aborter,
                projectRevision,
                commandBatch,
                parsedCommandBatch,
                onExecutionSettlementWarning: (warning) => {
                    state.commandExecutionSettlementWarning = warning;
                },
            });
            return undefined;
        }
        // A refinement always reaches here requiring confirmation: the planner carries `refines` only
        // beside `requiresConfirmation`, which escalates the risk policy to `confirm` in every mode that
        // compiles a batch for approval, and preview and plan refuse a refinement before this point.
        const refinedProposal = refinement?.status === 'admitted' ? refinement.confirmation : null;
        if (compiledActionExecution.requiresConfirmation) {
            const adoptedState = readAdoptedRecipeMetricState(compiledActionExecution);
            const measurement =
                adoptedState === null
                    ? null
                    : await measureAdoptedRecipeProposal({
                          runId: admission.runId,
                          assistantMessageId,
                          prompt: request.userText,
                          context,
                          revision: projectRevision,
                          compiled: compiledActionExecution,
                          state: adoptedState,
                      });
            if (
                measurement !== null &&
                settleUnpersistedAdoptedMeasurement({
                    runId: admission.runId,
                    batchId: parsedCommandBatch.envelope.batchId,
                    targetIds: confirmationDescription.affectedIds,
                    assistantMessageId,
                    measurement,
                })
            ) {
                return undefined;
            }
            const confirmationId = persistPromptActionConfirmation({
                runId: admission.runId,
                prompt: request.userText,
                assistantMessageId,
                actions: result.actions,
                actionLabels: confirmationDescription.actionLabels,
                commandEnvelopes,
                commandBatch,
                ...readConfirmationMeasurement(measurement, compiledActionExecution),
                affectedIds: confirmationDescription.affectedIds,
                protectedUnchanged: confirmationDescription.protectedUnchanged,
                matchSelectorPredicates: result.matchSelectorPredicates,
                adoptedRecipes: result.adoptedRecipes,
                measuredPreview: result.measuredPreview,
                batchPosition: getBatchPosition(result.batchSchedule),
                protectionFacts,
                briefReadings:
                    result.briefReadings === undefined
                        ? undefined
                        : { ...result.briefReadings, trustCeiling: request.options?.trustCeiling ?? null },
                plannedRunLines: result.plannedRunLines,
                workflowCapabilityId: result.workflowCapabilityId,
                executionMode: result.executionMode,
                group: commandGroup,
                projectRevision,
                parsedCommandBatch,
                content:
                    result.plannedRunLines === undefined
                        ? confirmationDescription.content
                        : [confirmationDescription.content, '', ...result.plannedRunLines].join('\n'),
                supersedes: refinedProposal?.id ?? null,
            });
            if (confirmationId !== null && refinedProposal !== null) {
                // The replacement now waits in this request's run, so a Stop while the refined card
                // retires would cancel the replacement with it and leave neither card applicable.
                input.releaseStop();
                await refinedProposalSupersession.retire(refinedProposal, confirmationId);
            }
            return undefined;
        }
        const notice = readUnplannedChordMentionNotice({ prompt: request.userText, actions: result.actions, context });
        const receipt = await executeImmediatePromptCommand({
            runId: admission.runId,
            prompt: request.userText,
            actions: result.actions,
            assistantMessageId,
            abortController: aborter,
            projectRevision,
            executionMode: result.executionMode,
            group: commandGroup,
            unplannedChordNotice: notice,
            agentApproval: compiledActionExecution.allowApproval,
            commandBatch,
            parsedCommandBatch,
            onExecutionSettlementWarning: (warning) => {
                state.commandExecutionSettlementWarning = warning;
            },
        });
        if (result.batchSchedule !== undefined) {
            await proposeNextScheduledBatch({ runId: admission.runId });
        }
        return receipt;
    }
    if (result.rejectionReason) {
        tryRecordTerminalFailure({
            runId: admission.runId,
            error: normalizeAgentFailure({
                category: /schema/i.test(result.rejectionReason) ? 'schema' : 'resolution',
                source: 'provider-planning',
                knownDomain: true,
            }),
            terminal: true,
        });
        appendUserChatMessage({
            id: `msg-${crypto.randomUUID()}`,
            role: 'user',
            content: request.userText,
            timestamp: Date.now(),
        });
        appendChatMessage({
            id: `msg-${crypto.randomUUID()}`,
            role: 'assistant',
            content: `Command not executed: ${describePlanningRejection(result.rejectionReason)}`,
            timestamp: Date.now(),
            error: result.rejectionReason,
        });
        return undefined;
    }
    agentRunLifecycle.transitionPhase({ runId: admission.runId, phase: 'completed' });
    appendUserChatMessage({
        id: `msg-${crypto.randomUUID()}`,
        role: 'user',
        content: request.userText,
        timestamp: Date.now(),
        isCommandAction: true,
    });
    const declineText = describePlanningOutcome(result.planningOutcome);
    const baseText = declineText ?? 'No actions were matched or executed for your command.';
    const noticeArgs = { baseText, outcome: result.planningOutcome, prompt: request.userText, context };
    appendChatMessage({
        id: `msg-${crypto.randomUUID()}`,
        role: 'assistant',
        content: formatEmptyBatchNotice(noticeArgs),
        timestamp: Date.now(),
        error: declineText ?? 'No actions matched',
    });
    return undefined;
}

async function mapPromptFailure(input: {
    request: PromptChatRequestInput;
    admission: PromptRequestAdmission;
    aborter: AbortController;
    state: PromptRequestState;
    error: unknown;
}): Promise<void> {
    const { request, admission, aborter, state, error } = input;
    recordFailedToolLoopEvidence(admission.runId, error);
    const reason = error instanceof Error ? error.message : String(error);
    const configurationChanged = isAiRuntimeConfigurationChangedError(error);
    const proposalInvalidated = error instanceof AiProposalInvalidatedError;
    let settlementWarning: string | null = state.commandExecutionSettlementWarning;
    if (aborter.signal.aborted || configurationChanged || proposalInvalidated) {
        await agentRunCancellation.cancel({ runId: admission.runId, reason });
    } else if (state.planningLeaseSettled) {
        tryRecordTerminalFailure({
            runId: admission.runId,
            error: normalizeAgentFailure({
                category: 'internal',
                source: 'provider-planning',
                knownDomain: false,
            }),
            terminal: true,
        });
    } else {
        const settlement = settleAgentRunWorkLeaseSafely({
            lease: admission.planningLease,
            terminalState: 'failed',
            evidence: 'none',
            settle: agentRunWorkLease.settle,
            reportFailure: (settlementError) =>
                logger.error(
                    new Error(
                        admission.providerPlanning
                            ? 'Failed provider planning work lease settlement failed'
                            : 'Failed local planning work lease settlement failed',
                        {
                            cause: settlementError,
                        }
                    )
                ),
        });
        settlementWarning = settlement.warning;
        if (settlement.accepted) {
            tryRecordTerminalFailure({
                runId: admission.runId,
                error: normalizeAgentFailure({
                    category: 'internal',
                    source: 'provider-planning',
                    knownDomain: false,
                }),
                terminal: true,
            });
        }
    }
    let failureContent = 'Failed to process prompt command.';
    if (configurationChanged) {
        failureContent = 'Prompt cancelled because the AI configuration changed.';
    } else if (proposalInvalidated) {
        failureContent =
            'The project changed while this command was being planned. Review the current project and submit it again.';
    }
    const failureError = settlementWarning ? `${reason}\n\n${settlementWarning}` : reason;
    const failureContentWithWarning = settlementWarning
        ? `${failureContent}\n\n_${settlementWarning}_`
        : failureContent;
    const promptAssistantFailureContent = readPromptFailureContent({
        error,
        configurationChanged,
        settlementWarning,
    });
    if (state.assistantMessageId) {
        updateChatMessage(state.assistantMessageId, {
            isStreaming: false,
            content: promptAssistantFailureContent,
            error: failureError,
        });
        return;
    }
    appendUserChatMessage({
        id: `msg-${crypto.randomUUID()}`,
        role: 'user',
        content: request.userText,
        timestamp: Date.now(),
    });
    appendChatMessage({
        id: `msg-${crypto.randomUUID()}`,
        role: 'assistant',
        content: failureContentWithWarning,
        error: failureError,
        timestamp: Date.now(),
    });
}

export async function orchestratePromptChatRequest(
    input: PromptChatRequestInput
): Promise<AgentApplyReceipt | undefined> {
    const admissionResult = admitPromptRequest(input);
    if (admissionResult.status === 'hard-limit-reached') {
        const refusal = describeAgentRunCreationRefusal(admissionResult.reason);
        if (input.interactionMode === 'explain') {
            throw createAiRuntimeError(refusal);
        }
        appendUserChatMessage({
            id: `msg-${crypto.randomUUID()}`,
            role: 'user',
            content: input.userText,
            timestamp: Date.now(),
        });
        appendChatMessage({
            id: `msg-${crypto.randomUUID()}`,
            role: 'assistant',
            content: refusal,
            error: refusal,
            timestamp: Date.now(),
        });
        return undefined;
    }
    const admission = admissionResult.admission;
    const aborter = new AbortController();
    const state: PromptRequestState = {
        assistantMessageId: null,
        planningLeaseSettled: false,
        commandExecutionSettlementWarning: null,
    };
    setChatGenerating(true);
    setActiveAborter(aborter);
    const releasePlanningCancellation = agentRunCancellation.bindAbortController({
        runId: admission.runId,
        lease: admission.planningLease,
        controller: aborter,
        reason: admission.providerPlanning
            ? 'User cancelled the run while provider planning was active.'
            : 'User cancelled the run while local planning was active.',
    });
    const releaseStop = () => {
        releasePlanningCancellation();
        setActiveAborter(null);
    };
    const profileOptions = input.interactionMode === 'explain' ? { profile: 'readonly-answer' as const } : {};
    const initialMeasurement = trackInitialMeasurementProgress(admission.runId);
    const suggestion = input.options?.suggestion;
    const suggestionOptions = suggestion === undefined ? {} : { suggestion };
    try {
        const { context, result, projectRevision } = await planPromptActions({
            prompt: input.userText,
            ...profileOptions,
            signal: aborter.signal,
            onProviderResult: admission.providerPlanning
                ? (providerResult) => {
                      recordAgentProviderUsage(admission.runId, providerResult, providerResult.correlationId);
                  }
                : undefined,
            streamIdentity: {
                runId: admission.runId,
                requestId: admission.planningReceiptIdentity,
                cancellationGeneration: admission.planningLease.cancellationGeneration,
            },
            onProviderAttempt: admission.providerPlanning
                ? ({ backend, correlationId, estimatedTotalTokens, estimate }) => {
                      const budgetReservation = agentRunLifecycle.reserveBudget({
                          runId: admission.runId,
                          attemptId: correlationId,
                          category: getProviderBudgetCategory(backend),
                          estimate: estimatedTotalTokens,
                          provenance: 'versioned-estimate',
                          estimateMethod: estimate.method,
                      });
                      return budgetReservation.status === 'reserved'
                          ? { status: 'admitted' as const }
                          : { status: 'rejected' as const, reason: budgetReservation.reason ?? 'agent budget limit' };
                  }
                : undefined,
            onLocalWorkAttempt: agentWorkBudget.admitStemPreparation(admission.runId),
            providerPlanning: admission.providerPlanning ? 'enabled' : 'disabled',
            // Read before this request joins the thread, so the thread holds only its earlier turns.
            thread: readChatThreadContext(),
            onVibeRunProgress: initialMeasurement.report,
            ...suggestionOptions,
        });
        initialMeasurement.clear();
        if (!settleCompletedPlanning(admission, input.userText)) {
            return undefined;
        }
        state.planningLeaseSettled = true;
        return await dispatchPromptPlan({
            request: input,
            admission,
            aborter,
            releaseStop,
            state,
            context,
            result,
            projectRevision,
        });
    } catch (error) {
        initialMeasurement.clear();
        await mapPromptFailure({ request: input, admission, aborter, state, error });
    } finally {
        releaseStop();
        setChatGenerating(false);
    }
    return undefined;
}
