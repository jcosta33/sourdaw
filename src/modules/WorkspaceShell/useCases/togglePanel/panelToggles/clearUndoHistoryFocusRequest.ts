import { undoHistoryFocusRequestStore } from '../../../stores/undoHistoryFocusRequestStore';

export const clearUndoHistoryFocusRequest = (): void => {
    undoHistoryFocusRequestStore.set({ openedFrom: null });
};
