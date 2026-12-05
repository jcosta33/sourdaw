import { captureProjectIdentity, settlePendingProjectWritesAndCaptureRevision } from '#/modules/CrdtDocument/useCases';

import { MAX_THREAD_REQUEST_LENGTH } from '../models/ThreadContext';
import { agentRunStore } from '../stores/agentRunStore';
import { chatStore } from '../stores/chatStore';
import { readCreativeThreadSession, rememberCreativeThreadOutcome } from '../stores/creativeThreadSessionMirror';
import { type PendingAppActionConfirmation } from '../stores/pendingActionConfirmationStore';
import { buildThreadContext, readThreadWindow } from '../transformers/buildThreadContext';

import { readChatThreadContextSources } from './readChatThreadContextSources';
import { readCreativeThreadSessionForProject } from './readCreativeThreadSessionForProject';

type CaptureSettledCreativeThreadInput = {
    confirmation: PendingAppActionConfirmation;
    disposition: 'committed' | 'cancelled';
};

export function captureSettledCreativeThread({ confirmation, disposition }: CaptureSettledCreativeThreadInput): void {
    const projectIdentity = confirmation.approvalSnapshot.commandBatch?.authority.projectId;
    if (projectIdentity !== captureProjectIdentity()) {
        return;
    }
    const sources = readChatThreadContextSources({ confirmationId: confirmation.id, runId: confirmation.runId });
    const window = readThreadWindow(sources.messages);
    const messageIndex = window.findIndex((message) => message.id === confirmation.assistantMessageId);
    const message = window[messageIndex];
    if (message?.role !== 'assistant' || message.pendingActionConfirmationId !== confirmation.id) {
        return;
    }
    const card = sources.confirmations.find((candidate) => candidate.id === confirmation.id);
    const [creativeAuthorityId] = new Set(card?.creativeAuthorityIds);
    if (card === undefined || creativeAuthorityId === undefined) {
        return;
    }
    const thread = buildThreadContext({
        ...sources,
        messages: [message],
        confirmations: [card],
    });
    const outcome = disposition === 'committed' ? thread?.lastCommit : thread?.lastCancelled;
    const run = agentRunStore.value?.runs.find(({ runId }) => runId === confirmation.runId);
    if (outcome?.creativeInterpretation === undefined || outcome.batchId === undefined || run === undefined) {
        return;
    }
    const receiptId = disposition === 'committed' ? thread?.lastCommit?.receiptIds[0] : null;
    if (receiptId === undefined) {
        return;
    }

    try {
        settlePendingProjectWritesAndCaptureRevision();
        const retained = readCreativeThreadSessionForProject(readCreativeThreadSession());
        if (
            retained === null ||
            projectIdentity !== captureProjectIdentity() ||
            !chatStore.value?.messages.some(
                (item) => item.id === message.id && item.pendingActionConfirmationId === confirmation.id
            )
        ) {
            return;
        }
        rememberCreativeThreadOutcome(
            retained.scope,
            {
                runId: confirmation.runId,
                batchId: outcome.batchId,
                confirmationId: confirmation.id,
                receiptId,
                creativeAuthorityId,
                creativeInterpretation: outcome.creativeInterpretation,
                request: run.request.slice(0, MAX_THREAD_REQUEST_LENGTH),
                commands: outcome.commands,
                newerTurns: window.slice(messageIndex + 1).filter((item) => item.role === 'user').length,
            },
            retained.outcomes
        );
    } catch {
        // A missing document witness must not change the user's completed result.
    }
}
