import { runWithAutomergeStorageTransaction } from '#/infra/store/storage/createAutomergeStorage';

import { type CallbackUndoEntry } from '../models/UndoEntry';
import { undoStore } from '../stores/undoStore';

function requiresSynchronousTransaction(entry?: CallbackUndoEntry): boolean {
    if (!entry || entry.prepareSiblingReplay) {
        return true;
    }
    const live = undoStore.value;
    if (!live) {
        return false;
    }
    return [...live.past, ...live.future].some(
        (candidate) =>
            candidate.kind === 'callback' && candidate.id !== entry.id && candidate.prepareSiblingReplay !== undefined
    );
}

/**
 * Run a callback undo/redo transition. When the entry or a sibling entry
 * carries a `prepareSiblingReplay` observer (or no entry metadata is supplied),
 * wrap it inside a synchronous Automerge storage transaction so store mutations
 * commit to CRDT truth before sibling observers run; otherwise preserve the
 * legacy deferred-rAF write path (#4858).
 */
export function runCallbackTransition(
    callback: () => unknown,
    rejectedSentinel: unknown,
    options?: { entry?: CallbackUndoEntry }
): boolean {
    if (!requiresSynchronousTransaction(options?.entry)) {
        return callback() !== rejectedSentinel;
    }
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
