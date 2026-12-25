import { type UndoEntry } from '../../models/UndoEntry';
import { undoStore } from '../../stores/undoStore';
import { undoTreeStore, type UndoTreeStoreState } from '../../stores/undoTree';

export type MacroUndoSnapshot = {
    readonly priorPast: readonly UndoEntry[];
    readonly priorPastIds: ReadonlySet<string>;
    readonly priorFuture: readonly UndoEntry[];
    readonly priorUndoTree: UndoTreeStoreState | null;
};

export function captureMacroUndoSnapshot(): MacroUndoSnapshot {
    const priorPast = undoStore.value?.past.slice() ?? [];
    const priorPastIds = new Set(priorPast.map((entry) => entry.id));
    const priorFuture = undoStore.value?.future.slice() ?? [];
    const priorUndoTree = undoTreeStore.value;
    return { priorPast, priorPastIds, priorFuture, priorUndoTree };
}
