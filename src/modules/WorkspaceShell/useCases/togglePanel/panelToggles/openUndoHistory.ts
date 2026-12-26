import { updateWorkspaceState } from '../../../repositories/updateWorkspaceState';

export const openUndoHistory = (): void => {
    updateWorkspaceState({ undoHistoryOpen: true });
};
