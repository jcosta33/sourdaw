import { type UndoEntry } from '../models/UndoEntry';
import { getUndoEditEpoch, getUndoHistoryEpoch } from '../stores/undoHistoryEpoch';
import { undoStore } from '../stores/undoStore';

import { undoTreeMoveTo } from './undoTree/undoTreeMoveTo';

/** The undo entry now at the top of `past`, or `null` when `past` is empty. */
export function currentEntryId(past: readonly UndoEntry[]): string | null {
    return past.length > 0 ? past[past.length - 1]!.id : null;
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
    undoStore.set({ past, future });
    undoTreeMoveTo(currentEntryId(past));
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
        if (initialPastIds.has(live.past[index]!.id)) {
            insertIndex = index + 1;
        }
    }
    const past = [...live.past.slice(0, insertIndex), ...pastEntries, ...live.past.slice(insertIndex)];
    const future = live.future.filter((entry) => !removedIds.has(entry.id));
    undoStore.set({ past, future });
    undoTreeMoveTo(currentEntryId(past));
}
