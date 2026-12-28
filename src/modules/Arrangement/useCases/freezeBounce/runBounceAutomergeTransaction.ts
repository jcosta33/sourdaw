import { runWithAutomergeStorageTransaction } from '#/infra/store/storage/createAutomergeStorage';

/** Run a selection-bounce store write inside a synchronous Automerge storage transaction. */
export function runBounceAutomergeTransaction(write: () => void): void {
    const transaction = runWithAutomergeStorageTransaction(undefined, write);
    if (transaction.status === 'threw') {
        transaction.abort();
        throw transaction.error;
    }
    try {
        transaction.commit();
    } catch (error) {
        transaction.abort();
        throw error;
    }
}
