import { logger } from '#/infra/logger/appLogger';
import { captureProjectIdentity, settlePendingProjectWritesAndCaptureRevision } from '#/modules/CrdtDocument/useCases';

import { MAX_THREAD_REQUEST_LENGTH } from '../models/ThreadContext';
import { creativeThreadSessionMirror } from '../repositories/creativeThreadSessionMirror';
import { agentRunStore } from '../stores/agentRunStore';
import { chatStore } from '../stores/chatStore';
import { type CreativeThreadOutcome } from '../stores/creativeThreadSessionMirror';
import { type PendingAppActionConfirmation } from '../stores/pendingActionConfirmationStore';
import { buildThreadContext, readThreadWindow } from '../transformers/buildThreadContext';

import { readChatThreadContextSources } from './readChatThreadContextSources';
import { readCreativeThreadSessionForProject } from './readCreativeThreadSessionForProject';

type CaptureSettledCreativeThreadInput = {
    confirmation: PendingAppActionConfirmation;
    disposition: 'committed' | 'cancelled';
};

function readSettledCard(confirmation: PendingAppActionConfirmation) {
    const sources = readChatThreadContextSources({ confirmationId: confirmation.id, runId: confirmation.runId });
    const window = readThreadWindow(sources.messages);
    const messageIndex = window.findIndex((message) => message.id === confirmation.assistantMessageId);
    const message = window[messageIndex];
    if (message?.role !== 'assistant' || message.pendingActionConfirmationId !== confirmation.id) {
        return null;
    }
    const card = sources.confirmations.find((candidate) => candidate.id === confirmation.id);
    const [creativeAuthorityId] = new Set(card?.creativeAuthorityIds);
    if (card === undefined || creativeAuthorityId === undefined) {
        return null;
    }
    const thread = buildThreadContext({
        ...sources,
        messages: [message],
        confirmations: [card],
    });
    if (thread === null) {
        return null;
    }
    return {
        thread,
        creativeAuthorityId,
        newerTurns: window.slice(messageIndex + 1).filter((item) => item.role === 'user').length,
    };
}

function projectSettledCreativeOutcome({
    confirmation,
    disposition,
}: CaptureSettledCreativeThreadInput): CreativeThreadOutcome | null {
    const card = readSettledCard(confirmation);
    if (card === null) {
        return null;
    }
    const { thread, creativeAuthorityId, newerTurns } = card;
    const outcome = disposition === 'committed' ? thread.lastCommit : thread.lastCancelled;
    const receiptId = disposition === 'committed' ? thread.lastCommit?.receiptIds[0] : null;
    const run = agentRunStore.value?.runs.find(({ runId }) => runId === confirmation.runId);
    if (
        outcome?.creativeInterpretation === undefined ||
        outcome.batchId === undefined ||
        run === undefined ||
        receiptId === undefined
    ) {
        return null;
    }
    return {
        runId: confirmation.runId,
        batchId: outcome.batchId,
        confirmationId: confirmation.id,
        receiptId,
        creativeAuthorityId,
        creativeInterpretation: outcome.creativeInterpretation,
        request: run.request.slice(0, MAX_THREAD_REQUEST_LENGTH),
        commands: outcome.commands,
        newerTurns,
    };
}

export function captureSettledCreativeThread({ confirmation, disposition }: CaptureSettledCreativeThreadInput): void {
    const projectIdentity = confirmation.approvalSnapshot.commandBatch?.authority.projectId;
    if (projectIdentity !== captureProjectIdentity()) {
        return;
    }
    const outcome = projectSettledCreativeOutcome({ confirmation, disposition });
    if (outcome === null) {
        return;
    }
    try {
        settlePendingProjectWritesAndCaptureRevision();
        const retained = readCreativeThreadSessionForProject(creativeThreadSessionMirror.read());
        if (
            retained === null ||
            projectIdentity !== captureProjectIdentity() ||
            !chatStore.value?.messages.some(
                (item) =>
                    item.id === confirmation.assistantMessageId && item.pendingActionConfirmationId === confirmation.id
            )
        ) {
            return;
        }
        creativeThreadSessionMirror.remember(retained.scope, outcome, retained.outcomes);
    } catch {
        logger.warn('Could not retain creative chat context against the settled project document');
    }
}
