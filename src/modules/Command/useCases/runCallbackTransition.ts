import {
    AutomergeStorageTransactionCommittedError,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';

import { type CallbackUndoEntry } from '../models/UndoEntry';
import { beginUndoNavigation, recordUndoNavigationWrite } from '../stores/undoNavigationStore';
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
    const endNavigation = beginUndoNavigation();
    try {
        if (!requiresSynchronousTransaction(options?.entry)) {
            // This legacy path has no transaction to inspect; whether the callback
            // applied is the only write signal history can observe here.
            const applied = callback() !== rejectedSentinel;
            if (applied) {
                recordUndoNavigationWrite();
            }
            return applied;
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
        const wroteProject = transaction.hasProjectWrites();
        try {
            transaction.commit();
        } catch (error) {
            const reachedStorage = error instanceof AutomergeStorageTransactionCommittedError;
            if (reachedStorage && wroteProject) {
                recordUndoNavigationWrite();
            }
            transaction.abort();
            throw error;
        }
        if (wroteProject) {
            recordUndoNavigationWrite();
        }
        return true;
    } finally {
        endNavigation();
    }
}
