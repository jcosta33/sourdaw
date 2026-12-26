import { type UndoEntry } from '../models/UndoEntry';
import { getUndoEditEpoch, getUndoHistoryEpoch } from '../stores/undoHistoryEpoch';
import { undoStore } from '../stores/undoStore';

import { undoTreeMoveTo } from './undoTree/undoTreeMoveTo';

export type RevertCommitGuard = {
    readonly startEpoch: number;
    readonly startEditEpoch: number;
    readonly initialPast: readonly UndoEntry[];
};

/**
 * Moves reverted entries from `past` to the front of `future`, read against the live stacks so an
 * entry committed while the inverses ran keeps its place, and moves the undo tree to the new top of
 * `past`. When a guard is provided, skips committing if the history was cleared or replaced and
 * avoids pushing reverted entries into `future` if a newer forward edit landed meanwhile.
 */
export function commitRevertedEntries(entries: readonly UndoEntry[], guard?: RevertCommitGuard): void {
    if (guard && getUndoHistoryEpoch() !== guard.startEpoch) {
        return;
    }
    const liveState = undoStore.value;
    if (!liveState || entries.length === 0) {
        return;
    }
    const revertedIds = new Set(entries.map((entry) => entry.id));
    const past = liveState.past.filter((entry) => !revertedIds.has(entry.id));
    let editedMeanwhile = false;
    if (guard) {
        const initialPastIds = new Set(guard.initialPast.map((entry) => entry.id));
        editedMeanwhile =
            getUndoEditEpoch() !== guard.startEditEpoch ||
            liveState.past.some((entry) => !initialPastIds.has(entry.id));
    }
    const future = editedMeanwhile ? liveState.future : [...entries, ...liveState.future];
    undoStore.set({ past, future });
    undoTreeMoveTo(past.length > 0 ? past[past.length - 1]!.id : null);
}
