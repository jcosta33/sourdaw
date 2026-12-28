import { guardReadonlyPlanningResult } from '../../models/PlanningProfile';
import { appendChatMessage } from '../../stores/chatStore';
import { describePlanningOutcome } from '../../transformers/describePlanningOutcome';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { appendUserChatMessage } from '../appendUserChatMessage';
import { agentRunCancellation } from '../cancelAgentRun';
import { formatEmptyBatchNotice } from '../formatEmptyBatchNotice';

import { admitPromptChatPlan } from './admitPromptChatPlan';
import { completeAnsweredPromptChatRun } from './completeAnsweredPromptChatRun';
import { completeRevertedPromptChatRun } from './completeRevertedPromptChatRun';
import { executePromptChatPlanActions } from './executePromptChatPlanActions';
import {
    type AgentApplyReceipt,
    type DispatchPromptChatPlanInput,
    type ExecutePromptChatPlanActionsInput,
    type PromptChatPlanContext,
    type PromptChatRequestInput,
    type PromptPlanRefusalCategory,
    type PromptPlanResult,
    type PromptRequestAdmission,
    type PromptRequestState,
} from './promptChatRequestContracts';
import { recordApplicationToolOnlyPlan } from './recordApplicationToolOnlyPlan';
import { refusePromptChatPlan } from './refusePromptChatPlan';

function getPromptPlanResult(request: PromptChatRequestInput, result: PromptPlanResult): PromptPlanResult {
    if (request.interactionMode === 'explain') {
        return guardReadonlyPlanningResult(result);
    }
    return result;
}

/**
 * The planner classifies every outcome it returns, but the chat reads the kind defensively before
 * any action list: a result without one still runs its batch or its empty-plan path.
 */
function readPromptPlanningOutcome(result: PromptPlanResult): PromptPlanResult['planningOutcome'] | undefined {
    return result.planningOutcome;
}

async function completeExplainPromptChatPlan(input: {
    request: PromptChatRequestInput;
    admission: PromptRequestAdmission;
    aborter: AbortController;
    result: PromptPlanResult;
    projectRevision: string;
}): Promise<void> {
    const { request, admission, aborter, result, projectRevision } = input;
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
        return;
    }
    if (result.rejectionReason) {
        await refusePromptChatPlan({
            request,
            admission,
            reason: result.rejectionReason,
            category: 'resolution',
            actions: [],
        });
        return;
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
}

function completeEmptyPromptChatPlan(input: {
    request: PromptChatRequestInput;
    admission: PromptRequestAdmission;
    context: PromptChatPlanContext;
    result: PromptPlanResult;
}): void {
    const { request, admission, context, result } = input;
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
}

async function completePromptChatPlanWithoutActions(input: {
    request: PromptChatRequestInput;
    admission: PromptRequestAdmission;
    context: PromptChatPlanContext;
    result: PromptPlanResult;
}): Promise<void> {
    const { request, admission, context, result } = input;
    if (result.rejectionReason) {
        let category: PromptPlanRefusalCategory = 'resolution';
        if (/schema/i.test(result.rejectionReason)) {
            category = 'schema';
        }
        await refusePromptChatPlan({
            request,
            admission,
            reason: result.rejectionReason,
            category,
            actions: [],
        });
        return;
    }
    completeEmptyPromptChatPlan({ request, admission, context, result });
}

async function completePromptChatRevertOrHandoff(input: {
    request: PromptChatRequestInput;
    admission: PromptRequestAdmission;
    aborter: AbortController;
    releaseStop: () => void;
    state: PromptRequestState;
    planningOutcome: PromptPlanResult['planningOutcome'] | undefined;
}): Promise<boolean> {
    const { request, admission, aborter, state, planningOutcome } = input;
    // An undo of the last commit carries no batch, so it is read before the action list too.
    if (planningOutcome?.kind === 'revert') {
        await completeRevertedPromptChatRun({
            request,
            admission,
            aborter,
            releaseStop: input.releaseStop,
            state,
            outcome: planningOutcome,
        });
        return true;
    }
    // Only the Prompt Bar asks the planner for a hand-off; reaching here means a planner defect, never no match.
    if (planningOutcome?.kind === 'chat-hand-off') {
        throw new Error('The chat planned its own request as a hand-off to the chat.');
    }
    return false;
}

type PromptChatNonActionOutcome =
    { completed: true } | { completed: false; interactionMode: ExecutePromptChatPlanActionsInput['interactionMode'] };

async function completePromptChatNonActionOutcome(input: {
    request: PromptChatRequestInput;
    admission: PromptRequestAdmission;
    aborter: AbortController;
    releaseStop: () => void;
    state: PromptRequestState;
    result: PromptPlanResult;
    planningOutcome: PromptPlanResult['planningOutcome'] | undefined;
    projectRevision: string;
}): Promise<PromptChatNonActionOutcome> {
    const { request, admission, aborter, releaseStop, state, result, planningOutcome, projectRevision } = input;
    // The outcome kind is read before the actions: an answer says the run changes nothing, so no
    // batch that arrived beside it may run.
    if (planningOutcome?.kind === 'answer') {
        await completeAnsweredPromptChatRun({
            request,
            admission,
            aborter,
            receipts: result.applicationToolReceipts ?? [],
            projectRevision,
            outcome: planningOutcome,
        });
        return { completed: true };
    }
    if (request.interactionMode === 'explain') {
        await completeExplainPromptChatPlan({ request, admission, aborter, result, projectRevision });
        return { completed: true };
    }
    if (
        await completePromptChatRevertOrHandoff({
            request,
            admission,
            aborter,
            releaseStop,
            state,
            planningOutcome,
        })
    ) {
        return { completed: true };
    }
    return { completed: false, interactionMode: request.interactionMode };
}

export async function dispatchPromptChatPlan(
    input: DispatchPromptChatPlanInput
): Promise<AgentApplyReceipt | undefined> {
    const { request, admission, aborter, state, context, projectRevision } = input;
    const result = getPromptPlanResult(request, input.result);
    const planningOutcome = readPromptPlanningOutcome(result);
    const nonActionOutcome = await completePromptChatNonActionOutcome({
        request,
        admission,
        aborter,
        releaseStop: input.releaseStop,
        state,
        result,
        planningOutcome,
        projectRevision,
    });
    if (nonActionOutcome.completed) {
        return undefined;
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
    const admissionDecision = admitPromptChatPlan({ request, result });
    if (admissionDecision.status === 'refused') {
        await refusePromptChatPlan({
            request,
            admission,
            reason: admissionDecision.reason,
            category: admissionDecision.category,
            actions: result.actions,
        });
        return undefined;
    }
    if (result.actions.length > 0) {
        return executePromptChatPlanActions({
            request,
            admission,
            aborter,
            releaseStop: input.releaseStop,
            scheduleNextBatch: input.scheduleNextBatch,
            state,
            context,
            result,
            projectRevision,
            refinement: admissionDecision.refinement,
            interactionMode: nonActionOutcome.interactionMode,
        });
    }
    await completePromptChatPlanWithoutActions({ request, admission, context, result });
    return undefined;
}
