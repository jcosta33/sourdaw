import { logger } from '#/infra/logger/appLogger';

import { createAiRuntimeError } from '../../errors/AiRuntimeError';
import { type AgentRunCreationRefusalReason, describeAgentRunCreationRefusal } from '../../models/AgentResourceLimits';
import { type RunnableAiBackend } from '../../models/LlmOrchestrationTypes';
import {
    appendChatMessage,
    removeChatMessage,
    setActiveAborter,
    setChatGenerating,
    updateChatMessage,
} from '../../stores/chatStore';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { agentRunWorkLease } from '../agentRunWorkLease';
import { agentWorkBudget } from '../agentWorkBudget';
import { appendUserChatMessage } from '../appendUserChatMessage';
import { agentRunCancellation } from '../cancelAgentRun';
import { getProjectContext } from '../getProjectContext';
import { type MeasurementUnitProgress } from '../measureProjectUnit';
import { planPromptActions } from '../planPromptActions';
import { readChatThreadContext } from '../readChatThreadContext';
import { recordAgentProviderUsage } from '../recordAgentProviderUsage';

import { admitPromptChatRequest } from './admitPromptChatRequest';
import { describeInitialMeasurementProgress } from './describeInitialMeasurementProgress';
import { dispatchPromptChatPlan } from './dispatchPromptChatPlan';
import { mapPromptChatFailure } from './mapPromptChatFailure';
import {
    type AgentApplyReceipt,
    type PromptChatRequestInput,
    type PromptRequestAdmission,
    type PromptRequestState,
} from './promptChatRequestContracts';
import { proposeNextScheduledBatch } from './proposeNextScheduledBatch';
import { AGENT_RUN_STALE_COMPLETION_WARNING, settleAgentRunWorkLeaseSafely } from './settleAgentRunWorkLeaseSafely';

type PlanPromptActionsOptions = Parameters<typeof planPromptActions>[0];

type InitialMeasurementProgress = ReturnType<typeof trackInitialMeasurementProgress>;

function getProviderBudgetCategory(backend: RunnableAiBackend): string {
    if (backend === 'cloud') {
        return 'remoteTokens';
    }
    return 'localAnalysis';
}

function getProviderPlanningOption(providerPlanning: boolean): 'enabled' | 'disabled' {
    if (providerPlanning) {
        return 'enabled';
    }
    return 'disabled';
}

function getProfileOptions(input: PromptChatRequestInput): Pick<PlanPromptActionsOptions, 'profile'> {
    if (input.interactionMode === 'explain') {
        return { profile: 'readonly-answer' };
    }
    return {};
}

function getSuggestionOptions(input: PromptChatRequestInput): Pick<PlanPromptActionsOptions, 'suggestion'> {
    const suggestion = input.options?.suggestion;
    if (suggestion === undefined) {
        return {};
    }
    return { suggestion };
}

function createProviderResultRecorder(admission: PromptRequestAdmission): PlanPromptActionsOptions['onProviderResult'] {
    if (!admission.providerPlanning) {
        return undefined;
    }
    return (providerResult) => {
        recordAgentProviderUsage(admission.runId, providerResult, providerResult.correlationId);
    };
}

function createProviderAttemptAdmission(
    admission: PromptRequestAdmission
): PlanPromptActionsOptions['onProviderAttempt'] {
    if (!admission.providerPlanning) {
        return undefined;
    }
    return ({ backend, correlationId, estimatedTotalTokens, estimate }) => {
        const budgetReservation = agentRunLifecycle.reserveBudget({
            runId: admission.runId,
            attemptId: correlationId,
            category: getProviderBudgetCategory(backend),
            estimate: estimatedTotalTokens,
            provenance: 'versioned-estimate',
            estimateMethod: estimate.method,
        });
        if (budgetReservation.status === 'reserved') {
            return { status: 'admitted' as const };
        }
        return { status: 'rejected' as const, reason: budgetReservation.reason ?? 'agent budget limit' };
    };
}

function getPlanningCancellationReason(providerPlanning: boolean): string {
    if (providerPlanning) {
        return 'User cancelled the run while provider planning was active.';
    }
    return 'User cancelled the run while local planning was active.';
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

function getCompletedSettlementFailureMessage(providerPlanning: boolean): string {
    if (providerPlanning) {
        return 'Completed provider planning work lease settlement failed';
    }
    return 'Completed local planning work lease settlement failed';
}

function settleCompletedPlanning(input: PromptRequestAdmission, userText: string): boolean {
    const settlement = settleAgentRunWorkLeaseSafely({
        lease: input.planningLease,
        terminalState: 'completed',
        evidence: 'none',
        settle: agentRunWorkLease.settle,
        reportFailure: (settlementError) =>
            logger.error(
                new Error(getCompletedSettlementFailureMessage(input.providerPlanning), {
                    cause: settlementError,
                })
            ),
    });
    if (settlement.accepted && settlement.warning === null) {
        return true;
    }
    appendPlanRetentionWarning(userText, settlement.warning ?? AGENT_RUN_STALE_COMPLETION_WARNING);
    return false;
}

function refusePromptChatRequestAdmission(
    input: PromptChatRequestInput,
    refusalReason: AgentRunCreationRefusalReason
): undefined {
    const refusal = describeAgentRunCreationRefusal(refusalReason);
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

async function planPromptChatActions(
    input: PromptChatRequestInput,
    admission: PromptRequestAdmission,
    aborter: AbortController,
    initialMeasurement: InitialMeasurementProgress
): Promise<Awaited<ReturnType<typeof planPromptActions>>> {
    return planPromptActions({
        prompt: input.userText,
        ...getProfileOptions(input),
        signal: aborter.signal,
        onProviderResult: createProviderResultRecorder(admission),
        streamIdentity: {
            runId: admission.runId,
            requestId: admission.planningReceiptIdentity,
            cancellationGeneration: admission.planningLease.cancellationGeneration,
        },
        onProviderAttempt: createProviderAttemptAdmission(admission),
        onLocalWorkAttempt: agentWorkBudget.admitStemPreparation(admission.runId),
        providerPlanning: getProviderPlanningOption(admission.providerPlanning),
        // Read before this request joins the thread, so the thread holds only its earlier turns.
        thread: readChatThreadContext(),
        onVibeRunProgress: initialMeasurement.report,
        ...getSuggestionOptions(input),
    });
}

async function runAdmittedPromptChatRequest(
    input: PromptChatRequestInput,
    admission: PromptRequestAdmission
): Promise<AgentApplyReceipt | undefined> {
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
        reason: getPlanningCancellationReason(admission.providerPlanning),
    });
    function releaseStop(): void {
        releasePlanningCancellation();
        setActiveAborter(null);
    }
    const initialMeasurement = trackInitialMeasurementProgress(admission.runId);
    try {
        const planned = await planPromptChatActions(input, admission, aborter, initialMeasurement);
        initialMeasurement.clear();
        if (!settleCompletedPlanning(admission, input.userText)) {
            return undefined;
        }
        state.planningLeaseSettled = true;
        return await dispatchPromptChatPlan({
            request: input,
            admission,
            aborter,
            releaseStop,
            scheduleNextBatch: () => proposeNextScheduledBatch({ runId: admission.runId }),
            state,
            context: planned.context,
            result: planned.result,
            projectRevision: planned.projectRevision,
        });
    } catch (error) {
        initialMeasurement.clear();
        await mapPromptChatFailure({ request: input, admission, aborter, state, error });
    } finally {
        releaseStop();
        setChatGenerating(false);
    }
    return undefined;
}

export async function orchestratePromptChatRequest(
    input: PromptChatRequestInput
): Promise<AgentApplyReceipt | undefined> {
    const admissionResult = admitPromptChatRequest(input);
    if (admissionResult.status === 'hard-limit-reached') {
        return refusePromptChatRequestAdmission(input, admissionResult.reason);
    }
    return runAdmittedPromptChatRequest(input, admissionResult.admission);
}
