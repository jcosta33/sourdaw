import { undoHistoryStore } from '#/modules/Command/stores';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';

import { agentRunStore } from '../stores/agentRunStore';
import { aiActionHistoryStore } from '../stores/aiActionHistoryStore';
import { chatStore } from '../stores/chatStore';
import { pendingActionConfirmationStore } from '../stores/pendingActionConfirmationStore';
import { type ThreadContextSources } from '../transformers/buildThreadContext';

import { assembleThreadContextSources } from './assembleThreadContextSources';

export function readChatThreadContextSources(only?: { confirmationId: string; runId: string }): ThreadContextSources {
    const confirmations = pendingActionConfirmationStore.value?.confirmations ?? [];
    const runs = agentRunStore.value?.runs ?? [];
    return assembleThreadContextSources({
        messages: chatStore.value?.messages ?? [],
        confirmations: only ? confirmations.filter(({ id }) => id === only.confirmationId) : confirmations,
        runs: only ? runs.filter(({ runId }) => runId === only.runId) : runs,
        actionGroups: aiActionHistoryStore.value?.groups ?? [],
        history: undoHistoryStore.value ?? { past: [], future: [] },
        projectId: captureProjectIdentity(),
    });
}
