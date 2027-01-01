let undoHistoryEpoch = 0;
let undoEditEpoch = 0;

/**
 * Monotonic counter advanced whenever the live undo/redo history is cleared or
 * replaced, so an in-flight undo, redo, revert, or rollback stops mutating a
 * different history.
 */
export function getUndoHistoryEpoch(): number {
    return undoHistoryEpoch;
}

export function advanceUndoHistoryEpoch(): void {
    undoHistoryEpoch += 1;
}

/**
 * Monotonic counter advanced whenever a forward edit lands (`pushUndoEntries`
 * with entries, or `discardRedoFuture`), so an in-flight undo or revert does
 * not push undone entries onto a redo stack a newer edit invalidated.
 */
export function getUndoEditEpoch(): number {
    return undoEditEpoch;
}

export function advanceUndoEditEpoch(): void {
    undoEditEpoch += 1;
}
