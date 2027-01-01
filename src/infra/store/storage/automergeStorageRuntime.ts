import { logger } from '#/infra/logger/appLogger';

import {
    flushAutomergeStorageWriteOwner as flushWriteOwner,
    flushMatchingAutomergeStorageWrites,
    runAutomergeStorageMutationOwner,
} from './automergeStorageCommit';
import {
    AutomergeStorageFlushError,
    AutomergeStorageTransactionCommittedError,
    AutomergeStorageTransactionValidationError,
} from './automergeStorageErrors';
import {
    type ActiveAutomergeStorageTransaction,
    type AutomergeStorageDocumentValidator,
    type AutomergeStoragePreparationScope,
    type AutomergeStoragePort,
    type AutomergeStorageRuntimeState,
    type AutomergeStorageTransactionControl,
    type AutomergeStorageTransactionOutcome,
    type AutomergeStorageTransactionResult,
    type AutomergeStorageTransactionScope,
    type PendingAutomergeStorageWrite,
} from './automergeStorageProtocolTypes';

/**
 * The process-wide runtime singleton: the only holder of the configured port,
 * the pending-write registry, open commit owners, the active transaction,
 * mutation provenance, projection resets and captured preparation scopes.
 * Every adapter and every writer crosses this boundary; nothing else holds or
 * mutates these fields.
 */
const runtimeState: AutomergeStorageRuntimeState = {
    port: null,
    pendingWrites: new Set(),
    openCommitOwners: new Set(),
    activeTransaction: undefined,
    mutationProvenance: undefined,
    projections: new Set(),
    preparationScopes: new WeakMap(),
};

export function getAutomergeStoragePort(): AutomergeStoragePort | null {
    return runtimeState.port;
}

export function getActiveAutomergeStorageTransaction(): ActiveAutomergeStorageTransaction | undefined {
    return runtimeState.activeTransaction;
}

export function isAutomergeStorageCommitOwnerOpen(owner: object): boolean {
    return runtimeState.openCommitOwners.has(owner);
}

export function assertAutomergeStorageTransactionOpen(transaction: ActiveAutomergeStorageTransaction): void {
    if (transaction.lifecycle === 'open') {
        return;
    }
    if (transaction.lifecycle === 'committing') {
        throw new Error('Automerge storage transaction is committing');
    }
    throw new Error(`Automerge storage transaction has already settled (${transaction.lifecycle})`);
}

export function getAutomergeStoragePreparationScope(scope: object): AutomergeStoragePreparationScope | undefined {
    return runtimeState.preparationScopes.get(scope);
}

export function resolveAutomergeStorageMessage(
    options: { readonly message: string | undefined } | undefined
): string | undefined {
    return options === undefined ? getAutomergeStoragePort()?.getSemanticMessage?.() : options.message;
}

/** Capture exact owner and semantic intent before the handler's first await, without staging a write. */
export function captureAutomergeStoragePreparationScope(): object | undefined {
    const transaction = runtimeState.activeTransaction;
    if (!transaction) {
        return undefined;
    }
    assertAutomergeStorageTransactionOpen(transaction);
    const token = Object.freeze({});
    runtimeState.preparationScopes.set(token, {
        transaction,
        message: resolveAutomergeStorageMessage(transaction.messageOptions),
    });
    return token;
}

/**
 * Exact storage transaction owner of the mutation currently reaching the
 * repository, or `undefined` for an unscoped mutation.
 *
 * A storage flush carries the scope captured when its pending write was
 * created, overriding whichever transaction happens to call the flush. With no
 * pending-write provenance, direct repository mutations fall back to the
 * ambient action transaction. This keeps delayed owned commits owned, foreign
 * buffered writes foreign, and direct in-action document mutations attributed
 * to the same exact owner as the action's adapter writes.
 */
export function getCurrentAutomergeStorageMutationOwner(): object | undefined {
    if (runtimeState.mutationProvenance) {
        return runtimeState.mutationProvenance.owner;
    }
    return runtimeState.activeTransaction?.commitOwner;
}

export function runWithAutomergeStorageMutationOwner<Result>(
    owner: object | undefined,
    callback: () => Result
): Result {
    return runAutomergeStorageMutationOwner(runtimeState, owner, callback);
}

/** Capture provenance for synchronous authority checks after an asynchronous preparation. */
export function captureAutomergeStorageMutationAuthority(assertAuthority: () => void): () => void {
    const owner = getCurrentAutomergeStorageMutationOwner();
    return (): void => {
        if (owner && !runtimeState.openCommitOwners.has(owner)) {
            throw new Error('Captured Automerge storage owner is no longer open');
        }
        runAutomergeStorageMutationOwner(runtimeState, owner, assertAuthority);
    };
}

/** Metadata accompanies this owner's real document effect; it never creates a publication by itself. */
export function appendAutomergeStoragePublicationMetadata(docId: string, value: unknown): void {
    const transaction = runtimeState.activeTransaction;
    if (!transaction) {
        throw new Error('Publication metadata requires an entered storage transaction');
    }
    assertAutomergeStorageTransactionOpen(transaction);
    const members = transaction.publicationMetadata.get(docId) ?? [];
    members.push(structuredClone(value));
    transaction.publicationMetadata.set(docId, members);
}

/** Run one synchronous repository listener without inheriting its publisher's owner. */
export function runOutsideAutomergeStoragePublisherScope<Result>(callback: () => Result): Result {
    const previousTransaction = runtimeState.activeTransaction;
    const previousProvenance = runtimeState.mutationProvenance;
    runtimeState.activeTransaction = undefined;
    runtimeState.mutationProvenance = undefined;
    try {
        return callback();
    } finally {
        runtimeState.activeTransaction = previousTransaction;
        runtimeState.mutationProvenance = previousProvenance;
    }
}

export function isAutomergeStorageMutationOwned(): boolean {
    return getCurrentAutomergeStorageMutationOwner() !== undefined;
}

/**
 * Captures the transaction that is active right now, returning a function that
 * re-enters it later.
 *
 * Audit CC-10 — an `async` action handler runs inside the action's transaction
 * only until its first `await`; after that the ambient scope is gone and every
 * store write it makes commits on its own, outside the action's atomic commit,
 * and survives an abort that should have discarded it.
 *
 * A handler that writes after an `await` calls this **synchronously, before
 * that await**, and wraps the later writes in the returned function:
 *
 * ```ts
 * execute: async (action) => {
 *     const scope = captureAutomergeStorageTransactionScope();
 *     const rendered = await render(action);
 *     scope(() => { trackStore.set(rendered); });
 * }
 * ```
 *
 * Capture is explicit rather than implicit because browsers have no async
 * context propagation: keeping the ambient transaction installed across an
 * `await` would also capture writes made by unrelated code running in that
 * window, and this app dispatches many actions without awaiting them.
 *
 * With no transaction active the returned function simply runs the callback,
 * which is the correct unscoped behaviour for a handler invoked outside
 * `executeAppAction`.
 *
 * The returned function takes a **synchronous** callback. It restores the
 * previous ambient transaction in a `finally` that runs as soon as the
 * callback's synchronous portion returns, so `scope(async () => …)` un-scopes
 * at that callback's own first `await` and silently reproduces the bug this
 * exists to fix. Await outside, write inside; two writes separated by an
 * `await` need two calls. Capturing after an `await` degrades the same silent
 * way, since there is no longer a transaction to capture.
 */
export function captureAutomergeStorageTransactionScope(): AutomergeStorageTransactionScope {
    const capturedTransaction = runtimeState.activeTransaction;
    if (!capturedTransaction) {
        return (callback) => callback();
    }

    return (callback) => {
        assertAutomergeStorageTransactionOpen(capturedTransaction);
        const previous = runtimeState.activeTransaction;
        runtimeState.activeTransaction = capturedTransaction;
        try {
            return callback();
        } finally {
            runtimeState.activeTransaction = previous;
        }
    };
}

/**
 * Scope one action write path to an opaque snapshot transaction.
 *
 * `callback` receives a `scope` that re-enters this transaction, equivalent to
 * `captureAutomergeStorageTransactionScope()` called inside it.
 */
export function runWithAutomergeStorageTransaction<Result>(
    snapshotTransaction: object | undefined,
    callback: (scope: AutomergeStorageTransactionScope) => Result,
    options?: { readonly message: string | undefined }
): AutomergeStorageTransactionResult<Result> {
    const previousTransaction = runtimeState.activeTransaction;
    const transaction: ActiveAutomergeStorageTransaction = {
        commitOwner: Object.freeze({}),
        messageOptions: options === undefined ? undefined : Object.freeze({ message: options.message }),
        lifecycle: 'open',
        snapshotTransaction,
        publicationMetadata: new Map(),
    };
    runtimeState.activeTransaction = transaction;
    runtimeState.openCommitOwners.add(transaction.commitOwner);
    const commitValidators: Array<() => string | null> = [];
    const documentValidators = new Map<string, AutomergeStorageDocumentValidator>();
    const beforeMutationValidators = new Map<string, AutomergeStorageDocumentValidator>();
    let outcome: AutomergeStorageTransactionOutcome<Result>;

    const scope: AutomergeStorageTransactionScope = (scopedCallback) => {
        assertAutomergeStorageTransactionOpen(transaction);
        const previous = runtimeState.activeTransaction;
        runtimeState.activeTransaction = transaction;
        try {
            return scopedCallback();
        } finally {
            runtimeState.activeTransaction = previous;
        }
    };

    try {
        outcome = { status: 'returned', value: callback(scope) };
    } catch (error) {
        outcome = { status: 'threw', error };
    } finally {
        runtimeState.activeTransaction = previousTransaction;
    }

    const control: AutomergeStorageTransactionControl = {
        scope,
        abort(): void {
            abortAutomergeStorageTransaction(transaction);
        },
        commit(): void {
            commitAutomergeStorageTransaction(
                transaction,
                commitValidators,
                documentValidators,
                beforeMutationValidators
            );
        },
        hasProjectWrites: () =>
            [...runtimeState.pendingWrites].some((pending) => pending.commitOwner === transaction.commitOwner),
        validateCommit(validator): void {
            assertAutomergeStorageTransactionOpen(transaction);
            commitValidators.push(validator);
        },
        validateDocument(docId, validator, beforeMutation): void {
            assertAutomergeStorageTransactionOpen(transaction);
            if (documentValidators.has(docId)) {
                throw new Error(`Automerge storage transaction already has a validator for document: ${docId}`);
            }
            documentValidators.set(docId, validator);
            if (beforeMutation) {
                beforeMutationValidators.set(docId, beforeMutation);
            }
        },
    };

    return { ...outcome, ...control };
}

function abortAutomergeStorageTransaction(transaction: ActiveAutomergeStorageTransaction): void {
    if (transaction.lifecycle === 'committed' || transaction.lifecycle === 'aborted') {
        return;
    }
    assertAutomergeStorageTransactionOpen(transaction);
    transaction.lifecycle = 'aborted';
    runtimeState.openCommitOwners.delete(transaction.commitOwner);
    for (const pending of [...runtimeState.pendingWrites]) {
        if (
            pending.commitOwner === transaction.commitOwner &&
            pending.snapshotTransaction === transaction.snapshotTransaction
        ) {
            pending.abort();
        }
    }
}

function commitAutomergeStorageTransaction(
    transaction: ActiveAutomergeStorageTransaction,
    commitValidators: readonly (() => string | null)[],
    documentValidators: ReadonlyMap<string, AutomergeStorageDocumentValidator>,
    beforeMutationValidators: ReadonlyMap<string, AutomergeStorageDocumentValidator>
): void {
    if (transaction.lifecycle === 'committed' || transaction.lifecycle === 'aborted') {
        return;
    }
    assertAutomergeStorageTransactionOpen(transaction);
    transaction.lifecycle = 'committing';
    try {
        for (const validateCommit of commitValidators) {
            const validationFailure = validateCommit();
            if (validationFailure) {
                throw new AutomergeStorageTransactionValidationError(validationFailure);
            }
        }
        runtimeState.openCommitOwners.delete(transaction.commitOwner);
        flushMatchingAutomergeStorageWrites({
            state: runtimeState,
            matches: (pending) =>
                pending.commitOwner === transaction.commitOwner &&
                pending.snapshotTransaction === transaction.snapshotTransaction,
            documentValidators,
            publicationMetadata: transaction.publicationMetadata,
            beforeMutationValidators,
        });
    } catch (error) {
        if (error instanceof AutomergeStorageFlushError && error.committedDocumentCount > 0) {
            transaction.lifecycle = 'committed';
            for (const pending of [...runtimeState.pendingWrites]) {
                if (
                    pending.commitOwner === transaction.commitOwner &&
                    pending.snapshotTransaction === transaction.snapshotTransaction
                ) {
                    pending.abort();
                }
            }
            throw new AutomergeStorageTransactionCommittedError(error.failure);
        }

        transaction.lifecycle = 'open';
        runtimeState.openCommitOwners.add(transaction.commitOwner);
        throw error instanceof AutomergeStorageFlushError ? error.failure : error;
    }
    transaction.lifecycle = 'committed';
}

export function flushAutomergeStorageWriteOwner(
    write: PendingAutomergeStorageWrite,
    attributeMutationsTo?: object
): void {
    flushWriteOwner(runtimeState, write, attributeMutationsTo);
}

/** Make a staged adapter write visible to the runtime's flush boundary. */
export function registerAutomergeStoragePendingWrite(write: PendingAutomergeStorageWrite): void {
    runtimeState.pendingWrites.add(write);
}

/** Remove a write whose terminal (commit, abort or defer) has been taken. */
export function releaseAutomergeStoragePendingWrite(write: PendingAutomergeStorageWrite): void {
    runtimeState.pendingWrites.delete(write);
}

export function flushAutomergeStorageWrites(snapshotTransaction?: object): void {
    flushMatchingAutomergeStorageWrites({
        state: runtimeState,
        matches: (pending) => snapshotTransaction === undefined || pending.snapshotTransaction === snapshotTransaction,
    });
}

/** Exists so a test helper can prove a write it made added a pending write, not just that one already exists. */
export function countPendingAutomergeStorageWrites(): number {
    return runtimeState.pendingWrites.size;
}

/**
 * A read-only fingerprint of the durable value carried by pending writes on
 * `docId`. Transient-only store writes contribute nothing, so a caller that
 * captures this before a transition cannot mistake a loading or dirty flag
 * publication for an edit. A pending durable write participates before its
 * animation frame flushes, which is the state a hard switch must not discard.
 */
export function capturePendingAutomergeStorageDurableWrites(docId: string): string {
    const matchingWrites = Array.from(runtimeState.pendingWrites).filter((pending) => pending.docId === docId);
    const durableWitnesses = matchingWrites.map((pending) => pending.readDurableWitness());
    const witnesses = durableWitnesses.filter((witness): witness is string => witness !== null);
    return JSON.stringify(witnesses);
}

/** Pending writes from another owner can make projected stores newer than the committed document. */
export function hasForeignPendingAutomergeStorageWrites(docId: string): boolean {
    return hasForeignPendingWritesForOwner(docId, getCurrentAutomergeStorageMutationOwner());
}

/** Pending writes on `docId` belonging to an owner other than the captured transaction `owner`. */
export function hasForeignPendingWritesForOwner(docId: string, owner?: object): boolean {
    return [...runtimeState.pendingWrites].some((pending) => pending.docId === docId && pending.commitOwner !== owner);
}

/** Pending writes staged by the active transaction make projected stores newer than the committed document. */
export function hasOwnedPendingAutomergeStorageWrites(docId: string): boolean {
    const owner = getCurrentAutomergeStorageMutationOwner();
    return [...runtimeState.pendingWrites].some((pending) => pending.docId === docId && pending.commitOwner === owner);
}

export function configureAutomergeStoragePort(port: AutomergeStoragePort | null): void {
    const previousPort = runtimeState.port;
    if (previousPort === port) {
        return;
    }
    runtimeState.port = port;
    if (previousPort === null) {
        // Writes buffered before any port existed never belonged to an
        // outgoing backend; they keep the deferred-baseline contract (#4109).
        return;
    }
    for (const pending of [...runtimeState.pendingWrites]) {
        pending.notePortChange?.();
    }
}

/**
 * Register one adapter's projection reset. The runtime calls it when the
 * document authority is replaced, before anything projects from the new
 * document.
 */
export function registerAutomergeStorageProjection(projection: { docId: string; resetProjection: () => void }): void {
    runtimeState.projections.add(projection);
}

/**
 * Drop the projected caches of every store backed by `docId` and restore each
 * one to its `hydrateMissing` default. Call this when the document authority is
 * replaced, before anything projects from the new document.
 */
export function resetAutomergeStorageProjections(docId: string): void {
    for (const projection of [...runtimeState.projections]) {
        if (projection.docId === docId) {
            // Guarded per projection: a throw partway through used to leave an
            // arbitrary subset of stores still holding the outgoing project
            // while the rest had been reset — the stale-bleed this function
            // exists to prevent, applied to whichever projections happened to
            // come after the failing one. Callers also treat "this returned" as
            // "every projection is reset", so it must not exit early.
            try {
                projection.resetProjection();
            } catch (error) {
                logger.error(new Error('Automerge projection reset failed', { cause: error }));
            }
        }
    }
}

export function waitForAutomergeSnapshotTransaction(snapshotTransaction?: object): Promise<void> {
    return getAutomergeStoragePort()?.waitForSnapshotTransaction?.(snapshotTransaction) ?? Promise.resolve();
}
