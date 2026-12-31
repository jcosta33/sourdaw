import { useSyncExternalStore } from 'react';

import { useStore } from '#/infra/store/useStore';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { undoHistoryStore } from '#/modules/Command/stores';
import {
    actionHistoryStore,
    captureProjectIdentity,
    subscribeToProjectIdentityChanges,
} from '#/modules/CrdtDocument/stores';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { type ChatMessage } from '../../../models/Chat';
import { agentRunStore } from '../../../stores/agentRunStore';
import { aiActionHistoryStore } from '../../../stores/aiActionHistoryStore';
import { discardedUndoStore } from '../../../stores/discardedUndoStore';
import { pendingActionConfirmationStore } from '../../../stores/pendingActionConfirmationStore';
import { selectChatChangeLines } from '../../../useCases/selectChatChangeLines';
import { selectChatCommits } from '../../../useCases/selectChatCommits';

// A store can boot without a value. Each stand-in is one object, so its snapshot stays stable.
const NO_CONFIRMATIONS: NonNullable<typeof pendingActionConfirmationStore.value> = { confirmations: [] };
const NO_RUNS: NonNullable<typeof agentRunStore.value> = { schemaVersion: 1, runs: [] };
const NO_AI_HISTORY: NonNullable<typeof aiActionHistoryStore.value> = { groups: [], panelOpen: false };
const NO_UNDO_HISTORY: NonNullable<typeof undoHistoryStore.value> = { past: [], future: [] };
const NO_ACTION_HISTORY: NonNullable<typeof actionHistoryStore.value> = { entries: [] };
const NO_DISCARDED_UNDOS: NonNullable<typeof discardedUndoStore.value> = { entriesByGroupId: new Map() };

/** A number, so that only a change of the master level redraws the thread, never a moving playhead. */
function readMasterGain(): number {
    return (transportStore.getSnapshot() ?? defaultTransportState).masterGain;
}

/**
 * What the histories say about each reply's change. A hook of its own, so that a change to the mix
 * alone, such as a moving fader, does not read every confirmation and run again.
 */
function useChatCommits(messages: readonly ChatMessage[]): ReturnType<typeof selectChatCommits> {
    const { confirmations } = useStore(pendingActionConfirmationStore, NO_CONFIRMATIONS);
    const { runs } = useStore(agentRunStore, NO_RUNS);
    const { groups } = useStore(aiActionHistoryStore, NO_AI_HISTORY);
    const history = useStore(undoHistoryStore, NO_UNDO_HISTORY);
    const { entries } = useStore(actionHistoryStore, NO_ACTION_HISTORY);
    const { entriesByGroupId } = useStore(discardedUndoStore, NO_DISCARDED_UNDOS);
    const projectId = useSyncExternalStore(subscribeToProjectIdentityChanges, captureProjectIdentity);
    return selectChatCommits({
        messages,
        confirmations,
        runs,
        actionGroups: groups,
        history,
        actionHistory: entries,
        discardedUndos: entriesByGroupId,
        projectId,
    });
}

export function useChatChangeLines(messages: readonly ChatMessage[]): ReturnType<typeof selectChatChangeLines> {
    const commits = useChatCommits(messages);
    const { tracks } = useStore(trackStore, defaultTrackState);
    const masterGain = useSyncExternalStore(transportStore.subscribeReact, readMasterGain);
    return selectChatChangeLines(commits, { tracks, masterGain });
}
