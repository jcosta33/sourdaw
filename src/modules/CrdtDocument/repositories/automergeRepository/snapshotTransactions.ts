import { type Doc, clone, load, save } from '@automerge/automerge';

import { type CrdtDocumentSnapshot } from '../../models/CrdtDocumentSnapshot';
import { type DocId } from '../../models/CrdtDocumentTypes';

import { type RepositoryState, repositoryState } from './repositoryState';
import { type AnyDoc } from './types';

/**
 * Active snapshot transaction state. A mutation participates only when it
 * carries this transaction's exact handle; concurrent unowned mutations are
 * never inferred from timing. Automerge v3 mutates WASM-backed docs in place,
 * so present bytes are captured before the mutation lands.
 */
export type SnapshotTransaction = {
    /** Unforgeable-by-identity handle passed only to owned mutation calls. */
    readonly handle: object;
    /** Docs dirtied during the transaction, in first-touch order. */
    readonly dirtied: Set<DocId>;
    /** Documents fenced against unowned writes without forcing snapshot capture. */
    readonly reserved: Set<DocId>;
    /** Pre-mutation membership/content, captured lazily on first touch. */
    readonly before: CrdtDocumentSnapshot;
};

type SnapshotContext = {
    readonly state: RepositoryState;
    activeTransaction: SnapshotTransaction | null;
    transactionQueue: Promise<unknown>;
};

type SnapshotRestoreEntry =
    | { readonly kind: 'absent'; readonly id: DocId }
    | { readonly kind: 'present'; readonly id: DocId; readonly replacement: Doc<AnyDoc> };

type SnapshotChanges = {
    membership: boolean;
    content: boolean;
    rootIdentity: boolean;
};

function createSnapshotTransactionOverlapError(id: DocId): Error {
    return new Error(`[AutomergeRepository] Unowned write to ${id} overlaps the active snapshot transaction`);
}

function decodeSnapshotEntries(snapshot: CrdtDocumentSnapshot): SnapshotRestoreEntry[] {
    const entries: SnapshotRestoreEntry[] = [];
    for (const [id, entry] of snapshot) {
        if (entry.state === 'present') {
            entries.push({ kind: 'present', id, replacement: load<AnyDoc>(entry.bytes) });
        } else {
            entries.push({ kind: 'absent', id });
        }
    }
    return entries;
}

function isMutationBlockedBySnapshotTransaction(
    context: SnapshotContext,
    id: DocId,
    snapshotTransaction?: object
): boolean {
    const transaction = context.activeTransaction;
    return Boolean(
        transaction &&
        snapshotTransaction !== transaction.handle &&
        (transaction.dirtied.has(id) || transaction.reserved.has(id))
    );
}

/** Capture one exact pre-mutation content/membership entry for an owned write. */
function captureBeforeMutation(context: SnapshotContext, id: DocId, snapshotTransaction?: object): void {
    const txn = context.activeTransaction;
    if (!txn) {
        return;
    }
    if (isMutationBlockedBySnapshotTransaction(context, id, snapshotTransaction)) {
        throw createSnapshotTransactionOverlapError(id);
    }
    if (snapshotTransaction !== txn.handle) {
        return;
    }
    txn.dirtied.add(id);
    if (txn.before.has(id)) {
        return;
    }

    const current = context.state.docs.get(id);
    if (current) {
        txn.before.set(id, { state: 'present', bytes: save(clone(current)) });
    } else {
        txn.before.set(id, { state: 'absent' });
    }
}

function snapshotDiscardsHistory(context: SnapshotContext, entries: readonly SnapshotRestoreEntry[]): boolean {
    for (const entry of entries) {
        if (entry.kind !== 'present') {
            continue;
        }
        const previous = context.state.docs.get(entry.id);
        if (previous !== undefined && !repositoryState.retainsActiveHistory(previous, entry.replacement)) {
            return true;
        }
    }
    return false;
}

function applySnapshotEntries(context: SnapshotContext, entries: readonly SnapshotRestoreEntry[]): SnapshotChanges {
    const changes: SnapshotChanges = { membership: false, content: false, rootIdentity: false };
    for (const entry of entries) {
        if (entry.kind === 'absent') {
            if (context.state.docs.delete(entry.id)) {
                changes.membership = true;
                if (entry.id === context.state.rootId) {
                    changes.rootIdentity = true;
                }
            }
            continue;
        }

        if (!context.state.docs.has(entry.id)) {
            changes.membership = true;
        }
        context.state.docs.set(entry.id, entry.replacement);
        changes.content = true;
        if (entry.id === context.state.rootId) {
            changes.rootIdentity = true;
        }
    }
    return changes;
}

/**
 * Restore exact content and membership from a transaction snapshot.
 * Unlike `loadAll`, this does NOT clear docs or handle IDB incremental chunks —
 * it replaces existing docs in-place and fires listeners exactly once.
 */
function restoreSnapshot(context: SnapshotContext, snapshot: CrdtDocumentSnapshot): void {
    const entries = decodeSnapshotEntries(snapshot);
    const discardsHistory = snapshotDiscardsHistory(context, entries);
    const changes = applySnapshotEntries(context, entries);
    if (!changes.membership && !changes.content) {
        return;
    }

    if (changes.rootIdentity) {
        repositoryState.markRootIdentityMutation();
    }
    if (changes.membership) {
        repositoryState.markDocumentIdentityMutation(context.state);
    } else {
        repositoryState.markMutation(context.state);
    }
    if (discardsHistory) {
        context.state.lastHistoryDiscardEpoch = context.state.mutationEpoch;
    }
    if (changes.rootIdentity) {
        repositoryState.notifyRootInstallation(context.state);
    }
    repositoryState.notifyListeners(context.state);
}

async function runTransaction(
    context: SnapshotContext,
    fn: (transaction: object) => Promise<void>
): Promise<{ before: CrdtDocumentSnapshot; after: CrdtDocumentSnapshot }> {
    const txn: SnapshotTransaction = {
        handle: Object.freeze({}),
        dirtied: new Set<DocId>(),
        reserved: new Set<DocId>(),
        before: new Map(),
    };

    context.activeTransaction = txn;
    try {
        await fn(txn.handle);
    } finally {
        context.activeTransaction = null;
    }

    const snapshotAfter: CrdtDocumentSnapshot = new Map();

    for (const id of txn.dirtied) {
        const postDoc = context.state.docs.get(id);
        if (postDoc) {
            snapshotAfter.set(id, { state: 'present', bytes: save(postDoc) });
        } else {
            snapshotAfter.set(id, { state: 'absent' });
        }
    }

    return { before: txn.before, after: snapshotAfter };
}

/**
 * Run an async operation and capture before/after binary snapshots
 * ONLY for the documents that were modified.
 *
 * Transactions are serialised through an internal queue: a second call
 * waits for the first to finish before opening, so two racing callers never
 * interleave their dirtied sets nor capture each other's mutations.
 */
function transactSnapshot(
    context: SnapshotContext,
    fn: (transaction: object) => Promise<void>
): Promise<{ before: CrdtDocumentSnapshot; after: CrdtDocumentSnapshot }> {
    const run = context.transactionQueue.then(() => runTransaction(context, fn));
    // Keep the queue tail alive even if this transaction rejects, so a
    // failed transaction does not wedge every later one.
    context.transactionQueue = run.then(
        () => undefined,
        () => undefined
    );
    return run;
}

/** Fence exact documents for an owning transaction without marking them mutated. */
function reserveSnapshotTransactionDocuments(
    context: SnapshotContext,
    snapshotTransaction: object,
    docIds: readonly DocId[]
): void {
    const txn = context.activeTransaction;
    if (!txn || snapshotTransaction !== txn.handle) {
        throw new Error('[AutomergeRepository] Snapshot document reservation requires the active transaction');
    }
    for (const docId of docIds) {
        txn.reserved.add(docId);
    }
}

function waitForSnapshotTransaction(context: SnapshotContext, snapshotTransaction?: object): Promise<void> {
    if (snapshotTransaction !== undefined && snapshotTransaction === context.activeTransaction?.handle) {
        return Promise.resolve();
    }
    return context.transactionQueue.then(() => undefined);
}

function readActiveTransaction(context: SnapshotContext): SnapshotTransaction | null {
    return context.activeTransaction;
}

function createSnapshotTransactions(state: RepositoryState) {
    const context: SnapshotContext = {
        state,
        activeTransaction: null,
        transactionQueue: Promise.resolve(),
    };
    return {
        publicOperations: {
            isMutationBlockedBySnapshotTransaction: (id: DocId, snapshotTransaction?: object): boolean =>
                isMutationBlockedBySnapshotTransaction(context, id, snapshotTransaction),
            transactSnapshot: (fn: (transaction: object) => Promise<void>) => transactSnapshot(context, fn),
            reserveSnapshotTransactionDocuments: (snapshotTransaction: object, docIds: readonly DocId[]): void =>
                reserveSnapshotTransactionDocuments(context, snapshotTransaction, docIds),
            waitForSnapshotTransaction: (snapshotTransaction?: object): Promise<void> =>
                waitForSnapshotTransaction(context, snapshotTransaction),
            restoreSnapshot: (snapshot: CrdtDocumentSnapshot): void => restoreSnapshot(context, snapshot),
        },
        captureBeforeMutation: (id: DocId, snapshotTransaction?: object): void =>
            captureBeforeMutation(context, id, snapshotTransaction),
        readActiveTransaction: (): SnapshotTransaction | null => readActiveTransaction(context),
    };
}

export const snapshotTransactions = Object.freeze({
    createSnapshotTransactionOverlapError,
    createSnapshotTransactions,
});
