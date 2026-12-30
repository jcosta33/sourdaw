import { useSyncExternalStore } from 'react';

import { useStore } from '#/infra/store/useStore';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { undoHistoryStore } from '#/modules/Command/stores';
import {
    actionHistoryStore,
    captureProjectIdentity,
    subscribeToProjectIdentityChanges,
} from '#/modules/CrdtDocument/stores';

import { type ChatMessage } from '../../../models/Chat';
import { agentRunStore } from '../../../stores/agentRunStore';
import { aiActionHistoryStore } from '../../../stores/aiActionHistoryStore';
import { pendingActionConfirmationStore } from '../../../stores/pendingActionConfirmationStore';
import { selectChatChangeLines } from '../../../useCases/selectChatChangeLines';

// A store can boot without a value. Each stand-in is one object, so its snapshot stays stable.
const NO_CONFIRMATIONS: NonNullable<typeof pendingActionConfirmationStore.value> = { confirmations: [] };
const NO_RUNS: NonNullable<typeof agentRunStore.value> = { schemaVersion: 1, runs: [] };
const NO_AI_HISTORY: NonNullable<typeof aiActionHistoryStore.value> = { groups: [], panelOpen: false };
const NO_UNDO_HISTORY: NonNullable<typeof undoHistoryStore.value> = { past: [], future: [] };
const NO_ACTION_HISTORY: NonNullable<typeof actionHistoryStore.value> = { entries: [] };

export function useChatChangeLines(messages: readonly ChatMessage[]): ReturnType<typeof selectChatChangeLines> {
    const { confirmations } = useStore(pendingActionConfirmationStore, NO_CONFIRMATIONS);
    const { runs } = useStore(agentRunStore, NO_RUNS);
    const { groups } = useStore(aiActionHistoryStore, NO_AI_HISTORY);
    const history = useStore(undoHistoryStore, NO_UNDO_HISTORY);
    const { entries } = useStore(actionHistoryStore, NO_ACTION_HISTORY);
    const { tracks } = useStore(trackStore, defaultTrackState);
    const projectId = useSyncExternalStore(subscribeToProjectIdentityChanges, captureProjectIdentity);
    return selectChatChangeLines({
        messages,
        confirmations,
        runs,
        actionGroups: groups,
        history,
        actionHistory: entries,
        projectId,
        tracks,
    });
}
