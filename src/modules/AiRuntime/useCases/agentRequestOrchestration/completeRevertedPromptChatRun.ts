import { logger } from '#/infra/logger/appLogger';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';

import { AGENT_RUN_TERMINAL_PHASES } from '../../models/AgentRun';
import { appendChatMessage, updateChatMessage } from '../../stores/chatStore';
import { normalizeAgentFailure } from '../agentErrorAndSaga';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { appendUserChatMessage } from '../appendUserChatMessage';
import { agentRunCancellation } from '../cancelAgentRun';
import { getAgentExecutionModeFailure } from '../getAgentExecutionModeFailure';

import {
    type CompleteRevertedPromptChatRunInput,
    type PromptChatRequestInput,
    type PromptRequestAdmission,
    type PromptRequestState,
} from './promptChatRequestContracts';
import { recordPromptChatTerminalFailure } from './recordPromptChatTerminalFailure';
import { refusePromptChatPlan } from './refusePromptChatPlan';
import { revertThreadCommit } from './revertThreadCommit';

type RevertedThreadCommit = Extract<Awaited<ReturnType<typeof revertThreadCommit>>, { status: 'reverted' }>;

function getRevertAuthorityFailure(request: PromptChatRequestInput): string | null {
    return getAgentExecutionModeFailure({
        mode: request.interactionMode,
        operation: 'commit',
        requiredTrustMode: 'apply-reversible',
        trustCeiling: request.options?.trustCeiling ?? 'destructive-commit',
    });
}

async function refuseUnauthorizedRevert(
    request: PromptChatRequestInput,
    admission: PromptRequestAdmission,
    authorityFailure: string
): Promise<void> {
    await refusePromptChatPlan({
        request,
        admission,
        reason: `Undoing the last committed change changes the project: ${authorityFailure}.`,
        category: 'authorization',
        actions: [],
    });
}

function appendUndoPromptMessages(request: PromptChatRequestInput, state: PromptRequestState): string {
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
    return assistantMessageId;
}

async function completeRevertedUndo(input: {
    request: PromptChatRequestInput;
    admission: PromptRequestAdmission;
    outcome: CompleteRevertedPromptChatRunInput['outcome'];
    runIsLive: () => boolean;
    reverted: RevertedThreadCommit;
    assistantMessageId: string;
}): Promise<void> {
    const { request, admission, outcome, runIsLive, reverted, assistantMessageId } = input;
    agentRunLifecycle.recordCommittedWork({
        runId: admission.runId,
        workId: `revert:${outcome.revertGroupId}`,
        receiptIdentity: `revert:${admission.runId}:${outcome.revertGroupId}`,
        committedRevision: captureProjectRevision(),
        completesRun: runIsLive(),
    });
    const undone = `Undid the last committed change:\n\n${reverted.labels.map((label) => `- ${label}`).join('\n')}`;
    let content = undone;
    if (reverted.warning !== null) {
        content = `${undone}\n\nWarning: ${reverted.warning}`;
    }
    updateChatMessage(assistantMessageId, { content });
    try {
        request.options?.onResumedPlanAccepted?.();
    } catch (error) {
        // The undo already landed and is recorded, so a decision that cannot be selected must not fail its run.
        logger.error(new Error('Resumed undo landed but its decision could not be selected', { cause: error }));
    }
}

/**
 * Undoes the thread's last commit as one group. Undoing changes the project, so only a mode and
 * trust ceiling that may commit a reversible change run it; the undo itself is reversible by redo.
 */
export async function completeRevertedPromptChatRun(input: CompleteRevertedPromptChatRunInput): Promise<void> {
    const { request, admission, aborter, releaseStop, state, outcome } = input;
    const authorityFailure = getRevertAuthorityFailure(request);
    if (authorityFailure !== null) {
        await refuseUnauthorizedRevert(request, admission, authorityFailure);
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
    releaseStop();
    function runIsLive(): boolean {
        const run = agentRunLifecycle.get(admission.runId);
        return run !== null && !AGENT_RUN_TERMINAL_PHASES.has(run.phase);
    }
    const assistantMessageId = appendUndoPromptMessages(request, state);
    // A cancel from elsewhere (the run's own Cancel, a project switch) still reaches the run: the
    // replay asks whether it is live as its last check before it writes, so one cancelled first writes
    // nothing, and one cancelled after leaves an undo the run must record as its committed work.
    const reverted = await revertThreadCommit(outcome.revertGroupId, runIsLive);
    if (reverted.status === 'refused') {
        if (!runIsLive()) {
            updateChatMessage(assistantMessageId, {
                content: 'Undo cancelled before it wrote anything. Nothing was undone.',
            });
            return;
        }
        recordPromptChatTerminalFailure({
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
    await completeRevertedUndo({
        request,
        admission,
        outcome,
        runIsLive,
        reverted,
        assistantMessageId,
    });
}
