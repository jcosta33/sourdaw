import { getWorkspaceState } from '../../../repositories/getWorkspaceState';
import { updateWorkspaceState } from '../../../repositories/updateWorkspaceState';

import { openUndoHistory } from './openUndoHistory';

/** Opening passes the focus request on, as `openUndoHistory` reads it. Closing moves no focus. */
export const toggleUndoHistory = (request?: Parameters<typeof openUndoHistory>[0]): void => {
    const current = getWorkspaceState();
    if (!current) {
        return;
    }
    if (current.undoHistoryOpen) {
        updateWorkspaceState({ undoHistoryOpen: false });
        return;
    }
    openUndoHistory(request);
};
