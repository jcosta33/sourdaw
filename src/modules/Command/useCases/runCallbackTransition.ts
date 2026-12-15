import { runWithAutomergeStorageTransaction } from '#/infra/store/storage/createAutomergeStorage';

/**
 * Run a callback undo/redo transition inside a synchronous Automerge storage
 * transaction so store mutations commit to CRDT truth before sibling replay
 * observers run, and abort cleanly if the callback throws or refuses.
 */
export function runCallbackTransition(callback: () => unknown, rejectedSentinel: unknown): boolean {
    const transaction = runWithAutomergeStorageTransaction(undefined, callback);
    if (transaction.status === 'threw') {
        transaction.abort();
        throw transaction.error;
    }
    if (transaction.value === rejectedSentinel) {
        transaction.abort();
        return false;
    }
    try {
        transaction.commit();
    } catch (error) {
        transaction.abort();
        throw error;
    }
    return true;
}
