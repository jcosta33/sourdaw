import { createStore } from '#/infra/store/createStore';

export type UndoHistoryFocusRequestState = {
    /** The key whose keyboard gesture opened the undo history. The panel clears it once it has taken focus. */
    openedFrom: 'undo' | 'redo' | null;
};

export const undoHistoryFocusRequestStore = createStore<UndoHistoryFocusRequestState>({
    initialData: { openedFrom: null },
});
