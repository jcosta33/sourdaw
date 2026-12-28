import { type UndoEntry } from '../../models/UndoEntry';
import { getUndoHistoryEpoch } from '../../stores/undoHistoryEpoch';
import { undoStore } from '../../stores/undoStore';
import { undoTreeStore, type UndoTreeStoreState } from '../../stores/undoTree';

export type MacroUndoSnapshot = {
    readonly historyEpoch: number;
    readonly priorPast: readonly UndoEntry[];
    readonly priorPastIds: ReadonlySet<string>;
    readonly priorFuture: readonly UndoEntry[];
    readonly priorUndoTree: UndoTreeStoreState | null;
};

export function captureMacroUndoSnapshot(): MacroUndoSnapshot {
    const historyEpoch = getUndoHistoryEpoch();
    const priorPast = undoStore.value?.past.slice() ?? [];
    const priorPastIds = new Set(priorPast.map((entry) => entry.id));
    const priorFuture = undoStore.value?.future.slice() ?? [];
    const priorUndoTree = undoTreeStore.value;
    return { historyEpoch, priorPast, priorPastIds, priorFuture, priorUndoTree };
}
