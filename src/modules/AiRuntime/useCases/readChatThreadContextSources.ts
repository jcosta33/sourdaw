import { undoHistoryStore } from '#/modules/Command/stores';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';

import { agentRunStore } from '../stores/agentRunStore';
import { aiActionHistoryStore } from '../stores/aiActionHistoryStore';
import { chatStore } from '../stores/chatStore';
import { pendingActionConfirmationStore } from '../stores/pendingActionConfirmationStore';
import { type ThreadContextSources } from '../transformers/buildThreadContext';

import { readConfirmationBatchId } from './agentRequestOrchestration/readConfirmationBatchId';
import { readMetricCreativeAuthorityIds } from './readMetricCreativeAuthorityIds';

function groupIdsOf(entries: ReadonlyArray<{ groupId?: string }>): ReadonlySet<string> {
    return new Set(entries.flatMap((entry) => (entry.groupId === undefined ? [] : [entry.groupId])));
}

export function readChatThreadContextSources(only?: { confirmationId: string; runId: string }): ThreadContextSources {
    const history = undoHistoryStore.value;
    const confirmations = pendingActionConfirmationStore.value?.confirmations ?? [];
    const runs = agentRunStore.value?.runs ?? [];
    return {
        messages: chatStore.value?.messages ?? [],
        confirmations: (only ? confirmations.filter(({ id }) => id === only.confirmationId) : confirmations).map(
            (confirmation) => ({
                ...confirmation,
                batchId: readConfirmationBatchId(confirmation),
                creativeAuthorityIds: readMetricCreativeAuthorityIds(confirmation.approvalSnapshot.metricGoalState),
            })
        ),
        runs: (only ? runs.filter(({ runId }) => runId === only.runId) : runs).map((run) => ({
            ...run,
            creativeAuthorityIds: readMetricCreativeAuthorityIds(run.plan?.metricGoalState),
        })),
        actionGroups: aiActionHistoryStore.value?.groups ?? [],
        projectId: captureProjectIdentity(),
        pastGroupIds: groupIdsOf(history?.past ?? []),
        futureGroupIds: groupIdsOf(history?.future ?? []),
    };
}
