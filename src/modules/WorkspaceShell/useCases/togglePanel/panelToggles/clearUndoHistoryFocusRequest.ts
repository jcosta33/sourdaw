import { undoHistoryFocusRequestStore } from '../../../stores/undoHistoryFocusRequestStore';

export function clearUndoHistoryFocusRequest(): void {
    undoHistoryFocusRequestStore.set({ openedFrom: null });
}
