import { type agentRunStore } from '../stores/agentRunStore';
import { type pendingActionConfirmationStore } from '../stores/pendingActionConfirmationStore';
import { type ThreadContextSources } from '../transformers/buildThreadContext';

import { readConfirmationBatchId } from './agentRequestOrchestration/readConfirmationBatchId';
import { readMetricCreativeAuthorityIds } from './readMetricCreativeAuthorityIds';
import { readPendingCreationRows } from './readPendingCreationRows';

type AssembleThreadContextSourcesInput = {
    messages: ThreadContextSources['messages'];
    confirmations: NonNullable<typeof pendingActionConfirmationStore.value>['confirmations'];
    runs: NonNullable<typeof agentRunStore.value>['runs'];
    actionGroups: ThreadContextSources['actionGroups'];
    history: { past: ReadonlyArray<{ groupId?: string }>; future: ReadonlyArray<{ groupId?: string }> };
    projectId: string;
};

function groupIdsOf(entries: ReadonlyArray<{ groupId?: string }>): ReadonlySet<string> {
    return new Set(entries.flatMap((entry) => (entry.groupId === undefined ? [] : [entry.groupId])));
}

/** What the thread reads, assembled from the store values the caller holds. */
export function assembleThreadContextSources({
    messages,
    confirmations,
    runs,
    actionGroups,
    history,
    projectId,
}: AssembleThreadContextSourcesInput): ThreadContextSources {
    return {
        messages,
        confirmations: confirmations.map((confirmation) => ({
            ...confirmation,
            batchId: readConfirmationBatchId(confirmation),
            pendingCreationRows:
                confirmation.status === 'proposed' ? readPendingCreationRows(confirmation.approvalSnapshot) : [],
            creativeAuthorityIds: readMetricCreativeAuthorityIds(confirmation.approvalSnapshot.metricGoalState),
        })),
        runs: runs.map((run) => ({
            ...run,
            creativeAuthorityIds: readMetricCreativeAuthorityIds(run.plan?.metricGoalState),
        })),
        actionGroups,
        projectId,
        pastGroupIds: groupIdsOf(history.past),
        futureGroupIds: groupIdsOf(history.future),
    };
}
