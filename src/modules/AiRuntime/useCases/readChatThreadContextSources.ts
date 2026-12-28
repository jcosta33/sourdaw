import { undoHistoryStore } from '#/modules/Command/stores';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';

import { agentRunStore } from '../stores/agentRunStore';
import { aiActionHistoryStore } from '../stores/aiActionHistoryStore';
import { chatStore } from '../stores/chatStore';
import { pendingActionConfirmationStore } from '../stores/pendingActionConfirmationStore';
import { type ThreadContextSources } from '../transformers/buildThreadContext';

import { readConfirmationBatchId } from './agentRequestOrchestration/readConfirmationBatchId';
import { readMetricCreativeAuthorityIds } from './readMetricCreativeAuthorityIds';
import { readPendingCreationRows } from './readPendingCreationRows';

function groupIdsOf(entries: ReadonlyArray<{ groupId?: string }>): ReadonlySet<string> {
    return new Set(entries.flatMap((entry) => (entry.groupId === undefined ? [] : [entry.groupId])));
}

function readThreadConfirmations(confirmationId?: string): ThreadContextSources['confirmations'] {
    const confirmations = pendingActionConfirmationStore.value?.confirmations ?? [];
    const matching =
        confirmationId === undefined ? confirmations : confirmations.filter(({ id }) => id === confirmationId);
    return matching.map((confirmation) => ({
        ...confirmation,
        batchId: readConfirmationBatchId(confirmation),
        pendingCreationRows:
            confirmation.status === 'proposed' ? readPendingCreationRows(confirmation.approvalSnapshot) : [],
        creativeAuthorityIds: readMetricCreativeAuthorityIds(confirmation.approvalSnapshot.metricGoalState),
    }));
}

function readThreadRuns(onlyRunId?: string): ThreadContextSources['runs'] {
    const runs = agentRunStore.value?.runs ?? [];
    const matching = onlyRunId === undefined ? runs : runs.filter(({ runId }) => runId === onlyRunId);
    return matching.map((run) => ({
        ...run,
        creativeAuthorityIds: readMetricCreativeAuthorityIds(run.plan?.metricGoalState),
    }));
}

export function readChatThreadContextSources(only?: { confirmationId: string; runId: string }): ThreadContextSources {
    const history = undoHistoryStore.value;
    return {
        messages: chatStore.value?.messages ?? [],
        confirmations: readThreadConfirmations(only?.confirmationId),
        runs: readThreadRuns(only?.runId),
        actionGroups: aiActionHistoryStore.value?.groups ?? [],
        projectId: captureProjectIdentity(),
        pastGroupIds: groupIdsOf(history?.past ?? []),
        futureGroupIds: groupIdsOf(history?.future ?? []),
    };
}
