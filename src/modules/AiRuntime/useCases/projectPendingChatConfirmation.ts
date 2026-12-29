import { parseVersionedCommandBatchEnvelope } from '#/modules/Command/useCases';

import { agentRunStore } from '../stores/agentRunStore';
import { chatStore } from '../stores/chatStore';
import { pendingActionConfirmationStore } from '../stores/pendingActionConfirmationStore';

import { approvedProjectRevision } from './approvedProjectRevision';
import { validateAgentRiskApproval } from './validateAgentRiskApproval';

type Confirmation = NonNullable<typeof pendingActionConfirmationStore.value>['confirmations'][number];
type Batch = Extract<ReturnType<typeof parseVersionedCommandBatchEnvelope>, { status: 'valid' }>['envelope'];

export function projectPendingChatConfirmation<Candidate>(
    confirmation: Confirmation,
    projectId: string,
    select: (batch: Batch) => Candidate | null
) {
    if (confirmation.status !== 'proposed' || confirmation.supersededBy !== null) {
        return null;
    }
    const message = chatStore.value?.messages.find(({ id }) => id === confirmation.assistantMessageId);
    const run = agentRunStore.value?.runs.find(({ runId }) => runId === confirmation.runId);
    if (
        message?.role !== 'assistant' ||
        message.agentRunId !== confirmation.runId ||
        message.pendingActionConfirmationId !== confirmation.id ||
        message.pendingActionConfirmationStatus !== 'proposed' ||
        run?.phase !== 'waiting-for-approval'
    ) {
        return null;
    }
    const { commandBatch, agentApproval } = confirmation.approvalSnapshot;
    if (commandBatch === undefined || agentApproval === undefined) {
        return null;
    }
    if (
        commandBatch.authority.projectId !== projectId ||
        agentApproval.sourceRevision !== commandBatch.authority.baseRevision ||
        confirmation.projectRevision !== agentApproval.sourceRevision ||
        !approvedProjectRevision.matchesLive(agentApproval.sourceRevision)
    ) {
        return null;
    }
    const parsed = parseVersionedCommandBatchEnvelope(commandBatch.serialized, commandBatch.authority);
    if (parsed.status !== 'valid') {
        return null;
    }
    if (
        parsed.envelope.runId !== run.runId ||
        !run.batches.some(
            (candidate) => candidate.batchId === parsed.envelope.batchId && candidate.status === 'waiting-for-approval'
        )
    ) {
        return null;
    }
    const candidate = select(parsed.envelope);
    if (candidate === null) {
        return null;
    }
    const validation = validateAgentRiskApproval({
        approval: agentApproval,
        commandBatch,
        confirmationId: confirmation.id,
        currentRevision: agentApproval.sourceRevision,
    });
    if (validation.status !== 'valid') {
        return null;
    }
    return candidate;
}
