import { logger } from '#/infra/logger/appLogger';
import { AutomergeStorageTransactionCommittedError } from '#/infra/store/storage/createAutomergeStorage';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { AppActionCommittedError, AppActionConflictError } from '../errors/AppActionExecutionError';

export function reportUndoRedoFailure(action: 'undo' | 'redo', error: unknown): void {
    if (error instanceof AppActionConflictError && error.reported) {
        return;
    }

    const label = action === 'undo' ? 'Undo' : 'Redo';

    logger.error(new Error(`${label} failed`, { cause: error }));

    if (error instanceof AppActionCommittedError || error instanceof AutomergeStorageTransactionCommittedError) {
        notifyUser(`${label} was applied, but a follow-up step failed. Check your project before continuing.`, 'error');
        return;
    }

    notifyUser(`${label} couldn't be applied. Check your project before continuing.`, 'error');
}
