import { undoHistoryStore } from '#/modules/Command/stores';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';

import { agentRunStore } from '../stores/agentRunStore';
import { aiActionHistoryStore } from '../stores/aiActionHistoryStore';
import { chatStore } from '../stores/chatStore';
import { pendingActionConfirmationStore } from '../stores/pendingActionConfirmationStore';
import { type ThreadContextSources } from '../transformers/buildThreadContext';

import { assembleThreadContextSources } from './assembleThreadContextSources';

function readStoredConfirmations(onlyId: string | undefined) {
    const confirmations = pendingActionConfirmationStore.value?.confirmations ?? [];
    if (onlyId === undefined) {
        return confirmations;
    }
    return confirmations.filter(({ id }) => id === onlyId);
}

function readStoredRuns(onlyRunId: string | undefined) {
    const runs = agentRunStore.value?.runs ?? [];
    if (onlyRunId === undefined) {
        return runs;
    }
    return runs.filter(({ runId }) => runId === onlyRunId);
}

export function readChatThreadContextSources(only?: { confirmationId: string; runId: string }): ThreadContextSources {
    return assembleThreadContextSources({
        messages: chatStore.value?.messages ?? [],
        confirmations: readStoredConfirmations(only?.confirmationId),
        runs: readStoredRuns(only?.runId),
        actionGroups: aiActionHistoryStore.value?.groups ?? [],
        history: undoHistoryStore.value ?? { past: [], future: [] },
        projectId: captureProjectIdentity(),
    });
}
