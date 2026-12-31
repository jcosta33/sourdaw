import { type UndoHistoryStoreState, undoHistoryStore } from '#/modules/Command/stores';

import { agentRunStore } from '../stores/agentRunStore';
import { discardedUndoStore } from '../stores/discardedUndoStore';

type UndoEntry = UndoHistoryStoreState['past'][number];

function readGroupIds(entries: readonly UndoEntry[]): ReadonlySet<string> {
    const groupIds = new Set<string>();
    for (const { groupId } of entries) {
        if (groupId !== undefined) {
            groupIds.add(groupId);
        }
    }
    return groupIds;
}

/** Only a request's change has a line to say it, so no other group's entries are kept. */
function isRequestGroup(groupId: string): boolean {
    const runs = agentRunStore.value?.runs ?? [];
    return runs.some((run) => run.receipts.some((receipt) => receipt.revertGroupId === groupId));
}

/**
 * Records the groups that were wholly on the redo side and are now on neither side, so were dropped
 * without a redo. A partly undone group is still applied in part, and one the history holds again
 * speaks for itself.
 */
function recordDiscardedUndos(before: UndoHistoryStoreState, after: UndoHistoryStoreState): void {
    // A reset, as a switch of branch or arrangement makes, empties both sides and may leave the song
    // holding a change that was undone, so nothing recorded can still be trusted.
    if (after.past.length === 0 && after.future.length === 0) {
        discardedUndoStore.set({ entriesByGroupId: new Map() });
        return;
    }

    const applied = readGroupIds(before.past);
    const held = readGroupIds([...after.past, ...after.future]);
    const entriesByGroupId = new Map(discardedUndoStore.value?.entriesByGroupId);
    for (const groupId of held) {
        entriesByGroupId.delete(groupId);
    }
    for (const groupId of readGroupIds(before.future)) {
        if (!applied.has(groupId) && !held.has(groupId) && isRequestGroup(groupId)) {
            const entries = before.future.filter((entry) => entry.groupId === groupId);
            entriesByGroupId.set(groupId, entries);
        }
    }
    discardedUndoStore.set({ entriesByGroupId });
}

/** Watches the undo history from startup, so a change dropped while no thread is shown is still known. */
export function initDiscardedUndoTracking(): () => void {
    let before = undoHistoryStore.value;
    return undoHistoryStore.subscribe((after) => {
        if (before !== null && after !== null) {
            recordDiscardedUndos(before, after);
        }
        before = after;
    });
}
