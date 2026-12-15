import { logger } from '#/infra/logger/appLogger';

export function abortLibraryTransaction(transaction: IDBTransaction | undefined): void {
    if (!transaction) {
        return;
    }
    try {
        transaction.abort();
    } catch (error) {
        if (error instanceof DOMException && error.name === 'InvalidStateError') {
            return;
        }
        logger.warn('[libraryPersistence] Could not abort storage write', { error });
    }
}
