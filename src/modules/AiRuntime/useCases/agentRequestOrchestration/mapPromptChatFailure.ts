import { logger } from '#/infra/logger/appLogger';

import { AiProposalInvalidatedError } from '../../errors/AiProposalInvalidatedError';
import { isAiRuntimeConfigurationChangedError } from '../../errors/AiRuntimeConfigurationChangedError';
import { appendChatMessage, updateChatMessage } from '../../stores/chatStore';
import { normalizeAgentFailure } from '../agentErrorAndSaga';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { agentRunWorkLease } from '../agentRunWorkLease';
import { appendUserChatMessage } from '../appendUserChatMessage';
import { agentRunCancellation } from '../cancelAgentRun';

import { readPromptFailureContent } from './agentPromptFailureContent';
import {
    type MapPromptChatFailureInput,
    type PromptChatRequestInput,
    type PromptRequestAdmission,
    type PromptRequestState,
} from './promptChatRequestContracts';
import { recordFailedToolLoopEvidence } from './recordFailedToolLoopEvidence';
import { recordPromptChatTerminalFailure } from './recordPromptChatTerminalFailure';
import { settleAgentRunWorkLeaseSafely } from './settleAgentRunWorkLeaseSafely';

function readFailureReason(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }
    return String(error);
}

function getFailedSettlementFailureMessage(providerPlanning: boolean): string {
    if (providerPlanning) {
        return 'Failed provider planning work lease settlement failed';
    }
    return 'Failed local planning work lease settlement failed';
}

function recordInternalPlanningFailure(runId: string): void {
    recordPromptChatTerminalFailure({
        runId,
        error: normalizeAgentFailure({
            category: 'internal',
            source: 'provider-planning',
            knownDomain: false,
        }),
        terminal: true,
    });
}

async function settleFailedPromptChatPlanning(input: {
    admission: PromptRequestAdmission;
    aborter: AbortController;
    state: PromptRequestState;
    configurationChanged: boolean;
    proposalInvalidated: boolean;
    reason: string;
}): Promise<string | null> {
    const { admission, aborter, state, configurationChanged, proposalInvalidated, reason } = input;
    let settlementWarning = state.commandExecutionSettlementWarning;
    if (aborter.signal.aborted || configurationChanged || proposalInvalidated) {
        await agentRunCancellation.cancel({ runId: admission.runId, reason });
        return settlementWarning;
    }
    if (state.planningLeaseSettled) {
        recordInternalPlanningFailure(admission.runId);
        return settlementWarning;
    }
    const settlement = settleAgentRunWorkLeaseSafely({
        lease: admission.planningLease,
        terminalState: 'failed',
        evidence: 'none',
        settle: agentRunWorkLease.settle,
        reportFailure: (settlementError) =>
            logger.error(
                new Error(getFailedSettlementFailureMessage(admission.providerPlanning), {
                    cause: settlementError,
                })
            ),
    });
    settlementWarning = settlement.warning;
    if (settlement.accepted) {
        recordInternalPlanningFailure(admission.runId);
    }
    return settlementWarning;
}

function writePromptChatFailure(input: {
    request: PromptChatRequestInput;
    state: PromptRequestState;
    error: unknown;
    configurationChanged: boolean;
    proposalInvalidated: boolean;
    settlementWarning: string | null;
    reason: string;
}): void {
    const { request, state, error, configurationChanged, proposalInvalidated, settlementWarning, reason } = input;
    let failureContent = 'Failed to process prompt command.';
    if (configurationChanged) {
        failureContent = 'Prompt cancelled because the AI configuration changed.';
    } else if (proposalInvalidated) {
        failureContent =
            'The project changed while this command was being planned. Review the current project and submit it again.';
    }
    let failureError = reason;
    if (settlementWarning) {
        failureError = `${reason}\n\n${settlementWarning}`;
    }
    let failureContentWithWarning = failureContent;
    if (settlementWarning) {
        failureContentWithWarning = `${failureContent}\n\n_${settlementWarning}_`;
    }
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

export async function mapPromptChatFailure(input: MapPromptChatFailureInput): Promise<void> {
    const { request, admission, aborter, state, error } = input;
    recordFailedToolLoopEvidence(admission.runId, error);
    const reason = readFailureReason(error);
    const configurationChanged = isAiRuntimeConfigurationChangedError(error);
    const proposalInvalidated = error instanceof AiProposalInvalidatedError;
    const settlementWarning = await settleFailedPromptChatPlanning({
        admission,
        aborter,
        state,
        configurationChanged,
        proposalInvalidated,
        reason,
    });
    writePromptChatFailure({
        request,
        state,
        error,
        configurationChanged,
        proposalInvalidated,
        settlementWarning,
        reason,
    });
}
