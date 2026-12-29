import { type UndoEntry } from '../models/UndoEntry';
import { getUndoEditEpoch, getUndoHistoryEpoch } from '../stores/undoHistoryEpoch';
import { advanceUndoNavigationRevision } from '../stores/undoNavigationRevisionStore';
import { undoStore } from '../stores/undoStore';

import { undoTreeMoveTo } from './undoTree/undoTreeMoveTo';

function currentEntryId(past: readonly UndoEntry[]): string | null {
    return past.at(-1)?.id ?? null;
}

export type UndoTransitionInput = {
    readonly startEpoch: number;
    readonly startEditEpoch: number;
    readonly initialPast: readonly UndoEntry[];
    readonly retainedPast: readonly UndoEntry[];
    readonly futureEntries: readonly UndoEntry[];
};

export function commitUndoTransition({
    startEpoch,
    startEditEpoch,
    initialPast,
    retainedPast,
    futureEntries,
}: UndoTransitionInput): void {
    if (getUndoHistoryEpoch() !== startEpoch) {
        return;
    }
    const live = undoStore.value;
    if (!live) {
        return;
    }
    const retainedIds = new Set(retainedPast.map((entry) => entry.id));
    const removedIds = new Set(initialPast.filter((entry) => !retainedIds.has(entry.id)).map((entry) => entry.id));
    const initialPastIds = new Set(initialPast.map((entry) => entry.id));
    const editedMeanwhile =
        getUndoEditEpoch() !== startEditEpoch || live.past.some((entry) => !initialPastIds.has(entry.id));
    const past = live.past.filter((entry) => !removedIds.has(entry.id));
    const future = editedMeanwhile ? live.future : [...futureEntries, ...live.future];
    advanceUndoNavigationRevision();
    undoStore.set({ past, future });
    undoTreeMoveTo(currentEntryId(past));
}
