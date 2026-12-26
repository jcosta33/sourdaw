import { updateWorkspaceState } from '../../../repositories/updateWorkspaceState';
import { undoHistoryFocusRequestStore } from '../../../stores/undoHistoryFocusRequestStore';

/** A request says the keyboard opened it, so the panel takes focus; without one focus stays where it is. */
export const openUndoHistory = (request?: { openedFrom: 'undo' | 'redo' }): void => {
    if (request) {
        undoHistoryFocusRequestStore.set({ openedFrom: request.openedFrom });
    }
    updateWorkspaceState({ undoHistoryOpen: true });
};
