import { type UndoEntry } from '../models/UndoEntry';
import { getUndoHistoryEpoch } from '../stores/undoHistoryEpoch';
import { advanceUndoNavigationRevision } from '../stores/undoNavigationRevisionStore';
import { undoStore } from '../stores/undoStore';

import { undoTreeMoveTo } from './undoTree/undoTreeMoveTo';

function currentEntryId(past: readonly UndoEntry[]): string | null {
    return past.at(-1)?.id ?? null;
}

export type RedoTransitionInput = {
    readonly startEpoch: number;
    readonly initialPast: readonly UndoEntry[];
    readonly initialFuture: readonly UndoEntry[];
    readonly retainedFuture: readonly UndoEntry[];
    readonly pastEntries: readonly UndoEntry[];
};

export function commitRedoTransition({
    startEpoch,
    initialPast,
    initialFuture,
    retainedFuture,
    pastEntries,
}: RedoTransitionInput): void {
    if (getUndoHistoryEpoch() !== startEpoch) {
        return;
    }
    const live = undoStore.value;
    if (!live) {
        return;
    }
    const retainedIds = new Set(retainedFuture.map((entry) => entry.id));
    const removedIds = new Set(initialFuture.filter((entry) => !retainedIds.has(entry.id)).map((entry) => entry.id));
    const initialPastIds = new Set(initialPast.map((entry) => entry.id));
    let insertIndex = 0;
    for (let index = 0; index < live.past.length; index++) {
        const entry = live.past[index];
        if (entry && initialPastIds.has(entry.id)) {
            insertIndex = index + 1;
        }
    }
    const past = [...live.past.slice(0, insertIndex), ...pastEntries, ...live.past.slice(insertIndex)];
    const future = live.future.filter((entry) => !removedIds.has(entry.id));
    advanceUndoNavigationRevision();
    undoStore.set({ past, future });
    undoTreeMoveTo(currentEntryId(past));
}
