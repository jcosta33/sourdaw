import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';

import { AiProposalInvalidatedError } from '../../errors/AiProposalInvalidatedError';
import { AGENT_RUN_TERMINAL_PHASES } from '../../models/AgentRun';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { agentRunCancellation } from '../cancelAgentRun';
import { settledProjectContentMatches } from '../settledProjectContentMatches';

import { appendAnswerChatMessages } from './appendAnswerChatMessages';
import { type CompleteAnsweredPromptChatRunInput } from './promptChatRequestContracts';
import { recordApplicationToolOnlyPlan } from './recordApplicationToolOnlyPlan';

function isRequestAborted(aborter: AbortController): boolean {
    return aborter.signal.aborted;
}

/**
 * An answer completes its run the same way on a first turn and on a decision resume: the receipts
 * it read are recorded, a resumed decision counts as settled by the replacement attempt, and the
 * reply is an ordinary assistant message.
 */
export async function completeAnsweredPromptChatRun(input: CompleteAnsweredPromptChatRunInput): Promise<void> {
    const { request, admission, aborter, receipts, projectRevision, outcome } = input;
    recordApplicationToolOnlyPlan({ runId: admission.runId, revision: projectRevision, receipts });
    if (isRequestAborted(aborter)) {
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
    if (isRequestAborted(aborter)) {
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
