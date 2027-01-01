import { logger } from '#/infra/logger/appLogger';

import { type AdapterPendingWrite, type AutomergeStorageAdapterState } from './automergeStorageAdapterState';
import {
    AutomergeStorageFlushError,
    AutomergeStorageSnapshotTransactionBlockedError,
    AutomergeStorageWriteConflictError,
} from './automergeStorageErrors';
import {
    type AutomergeStorageWriteContext,
    type ClaimedAutomergeStorageWrite,
    type PendingAutomergeStorageWrite,
    type PendingWritePreparation,
} from './automergeStorageProtocolTypes';
import {
    assertAutomergeStorageTransactionOpen,
    flushAutomergeStorageWriteOwner,
    getActiveAutomergeStorageTransaction,
    getAutomergeStoragePort,
    isAutomergeStorageCommitOwnerOpen,
    registerAutomergeStoragePendingWrite,
    resolveAutomergeStorageMessage,
    waitForAutomergeSnapshotTransaction,
} from './automergeStorageRuntime';
import { canonicalProjectionKey } from './projectionPreservesRawValue';

import type { AutomergeStorageAdapterAuthority } from './automergeStorageAdapterAuthority';
import type { AutomergeStorageSlotCodec } from './automergeStorageAdapterCodec';
import type { AutomergeStorageAdapterProjection } from './automergeStorageAdapterProjection';

export type AutomergeStorageAdapterWritesDeps<TData, TWriteMetadata> = {
    state: AutomergeStorageAdapterState<TData, TWriteMetadata>;
    codec: AutomergeStorageSlotCodec<TData, TWriteMetadata>;
    authority: AutomergeStorageAdapterAuthority<TData, TWriteMetadata>;
    projection: AutomergeStorageAdapterProjection<TData, TWriteMetadata>;
};

/**
 * One adapter's staged-write lifecycle: the per-owner intent coalescing, the
 * rAF and snapshot-wait scheduling, the unscoped-predecessor settlement and
 * the prepared write terminals. It decides when local intent may become a
 * document mutation; it holds no document-truth authority of its own.
 */
export class AutomergeStorageAdapterWrites<TData, TWriteMetadata> {
    private state: AutomergeStorageAdapterState<TData, TWriteMetadata>;
    private codec: AutomergeStorageSlotCodec<TData, TWriteMetadata>;
    private authority: AutomergeStorageAdapterAuthority<TData, TWriteMetadata>;
    private projection: AutomergeStorageAdapterProjection<TData, TWriteMetadata>;

    constructor(deps: AutomergeStorageAdapterWritesDeps<TData, TWriteMetadata>) {
        this.state = deps.state;
        this.codec = deps.codec;
        this.authority = deps.authority;
        this.projection = deps.projection;
    }

    private getWriteContext(): AutomergeStorageWriteContext {
        const state = this.state;
        const transaction = getActiveAutomergeStorageTransaction();
        if (transaction) {
            assertAutomergeStorageTransactionOpen(transaction);
            return {
                commitOwner: transaction.commitOwner,
                messageOptions: transaction.messageOptions,
                scoped: true,
                snapshotTransaction: transaction.snapshotTransaction,
            };
        }

        let unscopedPending: AdapterPendingWrite<TData, TWriteMetadata> | undefined;
        if (state.unscopedCommitOwner) {
            unscopedPending = state.pendingWritesByOwner.get(state.unscopedCommitOwner);
        }
        if (unscopedPending?.claimedExecution) {
            state.unscopedCommitOwner = undefined;
        }
        state.unscopedCommitOwner ??= Object.freeze({});
        return {
            commitOwner: state.unscopedCommitOwner,
            messageOptions: undefined,
            scoped: false,
            snapshotTransaction: undefined,
        };
    }

    private authoredBaseDocumentHeads(frozen: {
        authoredWithDocumentAuthority: boolean;
        baseDocumentHeads: readonly string[] | null;
    }): readonly string[] | null {
        if (!frozen.authoredWithDocumentAuthority) {
            return null;
        }
        return frozen.baseDocumentHeads;
    }

    private preparePendingWrite(
        pending: AdapterPendingWrite<TData, TWriteMetadata>,
        execution: ClaimedAutomergeStorageWrite,
        frozen: Pick<
            AdapterPendingWrite<TData, TWriteMetadata>,
            | 'authoredWithDocumentAuthority'
            | 'baseDocumentHeads'
            | 'baseDocumentPresence'
            | 'baseValue'
            | 'flushBaseUnknown'
            | 'message'
            | 'metadata'
            | 'revision'
            | 'value'
        >
    ): PendingWritePreparation {
        const state = this.state;
        if (
            state.pendingWritesByOwner.get(pending.write.commitOwner) !== pending ||
            pending.claimedExecution !== execution
        ) {
            // A newer pending already owns this slot; this one is inert and
            // its terminal is a no-op either way.
            return { status: 'defer' };
        }
        if (pending.rafId !== null) {
            cancelAnimationFrame(pending.rafId);
            pending.rafId = null;
        }
        // Superseded-write guard for UNSCOPED pendings: an rAF-deferred write
        // whose last set() predates the newest committed value would, on its
        // late flush, revert the CRDT slot — and recordCommittedWrite would
        // then surface the older value as the cache (the GrooveDropTarget
        // cache race: a pre-save write's slow rAF flush landed after the
        // save's scoped commit and dropped the just-committed template).
        // Scoped pendings are exempt: transaction commit order is deliberate
        // terminal order (compensating transactions legitimately commit older
        // values last).
        // Installing a hook does not make every write journaled. A null
        // capture keeps ordinary supersession; even an empty journal is intent.
        if (!pending.scoped && frozen.metadata === null && frozen.revision < state.committedSetRevision) {
            return { status: 'abandon' };
        }

        const port = getAutomergeStoragePort();
        if (!port) {
            // The CRDT is not wired yet (store seeded from initialData before
            // bootstrap). Nothing has ever committed, so the seeded value is
            // the only state the app has — drop the write, keep the value.
            return { status: 'defer' };
        }
        if (!port.hasDoc(state.docId)) {
            // Before this adapter has observed project authority, an absent
            // document means there is no authority yet. Keep bootstrap defaults
            // and other pre-project state visible regardless of which animation
            // frame the port became available on.
            if (!state.hasObservedDocumentAuthority) {
                return { status: 'defer' };
            }
            // Audit CC-5 — once authoritative state has existed, a missing
            // document means this optimistic write belongs to outgoing truth.
            return { status: 'abandon' };
        }

        state.hasObservedDocumentAuthority = true;

        const mutation = this.codec.createMutation({
            value: frozen.value,
            baseValue: frozen.baseValue,
            message: frozen.message,
            snapshotTransaction: pending.write.snapshotTransaction,
            execution,
            metadata: frozen.metadata,
            baseDocumentPresence: frozen.baseDocumentPresence,
            baseDocumentHeads: this.authoredBaseDocumentHeads(frozen),
            flushBaseUnknown: frozen.flushBaseUnknown,
        });
        if (!mutation) {
            return { status: 'defer' };
        }
        if (pending.prepared) {
            mutation.prepared = {
                ...pending.prepared,
                owner: pending.write.commitOwner,
                matches: () =>
                    pending.prepared?.matches() === true &&
                    frozen.revision === pending.revision &&
                    frozen.value === pending.value &&
                    frozen.baseValue === pending.baseValue &&
                    frozen.message === pending.message &&
                    frozen.metadata === null &&
                    frozen.baseDocumentPresence === pending.baseDocumentPresence,
            };
        }
        return { status: 'ready', mutation };
    }

    private createPendingWrite(
        context: AutomergeStorageWriteContext,
        initialMetadata: TWriteMetadata | null
    ): AdapterPendingWrite<TData, TWriteMetadata> {
        const state = this.state;
        // The first write in this adapter/transaction group owns its coalesced message.
        let pending: AdapterPendingWrite<TData, TWriteMetadata> | undefined;
        const getPending = (): AdapterPendingWrite<TData, TWriteMetadata> => {
            if (!pending) {
                throw new Error('Automerge storage pending write was not initialized');
            }
            return pending;
        };
        const write: PendingAutomergeStorageWrite = {
            abort: () => this.authority.abortPendingWrite(getPending()),
            commitOwner: context.commitOwner,
            readDurableWitness: () => {
                const current = getPending();
                const durableValue = this.codec.narrowToCrdt(current.value);
                const durableBase = this.codec.narrowToCrdt(current.baseValue);
                if (this.codec.sameDurableValue(durableValue, durableBase)) {
                    return null;
                }
                return canonicalProjectionKey(durableValue);
            },
            // Audit CC-5 — the deferred terminal. The write is dropped but
            // its value stays visible: the value is retained as the effective
            // committed baseline (issue #4109), so later recomputes fall back
            // to it until a genuine commit, hydrate, or projection reset
            // supersedes it. The retention is cache-level only and is never
            // written through the port. A write whose value is *not* truth
            // takes `abort` instead, so the cache can never keep serving a
            // write that will never land.
            didDefer: () => this.authority.deferPendingWrite(getPending()),
            docId: state.docId,
            claim: this.createClaim(context, getPending),
            scoped: context.scoped,
            notePortChange: () => {
                const current = getPending();
                if (state.pendingWritesByOwner.get(current.write.commitOwner) !== current) {
                    return;
                }
                current.baseDocumentPresence = undefined;
                current.flushBaseUnknown = true;
            },
            snapshotTransaction: context.snapshotTransaction,
        };
        pending = {
            authoredWithDocumentAuthority: state.hasObservedDocumentAuthority,
            baseDocumentHeads: this.codec.captureDocHeadsSnapshot(),
            baseDocumentPresence: this.codec.captureBaseDocumentPresence(),
            baseValue: state.cachedValue,
            // A base derived from a retained deferred baseline describes no
            // document (#4109, #5268).
            flushBaseUnknown: state.committedCacheIsDeferred,
            metadata: initialMetadata,
            message: resolveAutomergeStorageMessage(context.messageOptions),
            rafId: null,
            revision: state.cachedRevision,
            scoped: context.scoped,
            snapshotWaitToken: null,
            value: state.cachedValue,
            write,
            claimedExecution: null,
        };
        state.pendingWritesByOwner.set(context.commitOwner, pending);
        registerAutomergeStoragePendingWrite(write);
        this.schedulePendingWrite(pending);
        return pending;
    }

    private createClaim(
        context: AutomergeStorageWriteContext,
        getPending: () => AdapterPendingWrite<TData, TWriteMetadata>
    ): () => ClaimedAutomergeStorageWrite | null {
        const state = this.state;
        return () => {
            const current = getPending();
            if (
                state.pendingWritesByOwner.get(current.write.commitOwner) !== current ||
                current.claimedExecution !== null
            ) {
                return null;
            }
            const frozen = {
                authoredWithDocumentAuthority: current.authoredWithDocumentAuthority,
                baseDocumentHeads: current.baseDocumentHeads,
                baseDocumentPresence: current.baseDocumentPresence,
                // A pending whose base no longer describes the target
                // document flushes as a full-value write: null here means
                // "every field is this writer's delta", never "the writer
                // saw an empty document".
                baseValue: current.flushBaseUnknown ? null : current.baseValue,
                flushBaseUnknown: current.flushBaseUnknown,
                message: current.message,
                metadata: current.metadata === null ? null : state.metadataJournal.freeze(current.metadata),
                revision: current.revision,
                value: current.value,
            };
            let committedSameHeads = false;
            const execution: ClaimedAutomergeStorageWrite = {
                abort: () => this.authority.abortPendingWrite(current),
                commitOwner: context.commitOwner,
                didCommit: () => this.authority.recordCommittedWrite(current, frozen.revision, frozen.value),
                didCommitSameHeads: () => committedSameHeads,
                didConflict: () => this.authority.recordWriteConflictAuthority(current, frozen.revision),
                didDefer: () => this.authority.deferPendingWrite(current),
                docId: state.docId,
                isCurrent: () =>
                    state.pendingWritesByOwner.get(current.write.commitOwner) === current &&
                    current.claimedExecution === execution,
                markSameHeadsCommit: () => {
                    committedSameHeads = true;
                },
                prepare: () => this.preparePendingWrite(current, execution, frozen),
                releaseClaim: () => {
                    if (current.claimedExecution === execution) {
                        current.claimedExecution = null;
                    }
                },
                scoped: context.scoped,
                snapshotTransaction: context.snapshotTransaction,
            };
            current.claimedExecution = execution;
            return execution;
        };
    }

    private waitForSnapshotAndRetry(pending: AdapterPendingWrite<TData, TWriteMetadata>): void {
        const state = this.state;
        if (pending.snapshotWaitToken !== null) {
            return;
        }
        const token = Object.freeze({});
        const generation = state.projectionGeneration;
        pending.snapshotWaitToken = token;
        void waitForAutomergeSnapshotTransaction()
            .then(() => {
                if (
                    state.projectionGeneration !== generation ||
                    pending.snapshotWaitToken !== token ||
                    state.pendingWritesByOwner.get(pending.write.commitOwner) !== pending
                ) {
                    return undefined;
                }
                pending.snapshotWaitToken = null;
                this.schedulePendingWrite(pending);
                return undefined;
            })
            .catch((error: unknown) => {
                if (pending.snapshotWaitToken === token) {
                    pending.snapshotWaitToken = null;
                }
                logger.warn('[AutomergeStorage] Snapshot wait failed; deferred write remains pending:', error);
            });
    }

    private schedulePendingWrite(pending: AdapterPendingWrite<TData, TWriteMetadata>): void {
        const state = this.state;
        if (
            pending.rafId !== null ||
            pending.snapshotWaitToken !== null ||
            state.pendingWritesByOwner.get(pending.write.commitOwner) !== pending
        ) {
            return;
        }
        pending.rafId = requestAnimationFrame(() => {
            pending.rafId = null;
            try {
                flushAutomergeStorageWriteOwner(pending.write);
            } catch (error) {
                if (error instanceof AutomergeStorageSnapshotTransactionBlockedError) {
                    this.waitForSnapshotAndRetry(pending);
                    return;
                }
                logger.warn('[AutomergeStorage] CRDT write failed, in-memory state still updated:', error);
            }
        });
    }

    /**
     * Flush this adapter's outstanding unscoped write, if any, before a scoped
     * transaction's first write on the same slot commits on top of it.
     *
     * The scoped write's base was captured from the cache, which already
     * includes the predecessor's value. If the predecessor were left pending,
     * the document would lack content the scoped write's base and desired both
     * carry — the reconciler's ownership law (#4858) would then read that
     * content as "no delta of this writer's own" and skip it, stranding the
     * predecessor's edit outside the document (a concurrent clip edit vanished
     * on the next undo; a recording's punch-out extension reverted to its
     * provisional geometry). Landing the predecessor first makes the scoped
     * write reconcile against a document that already holds what its base
     * holds, so its skip decisions describe reality.
     *
     * The settlement's document mutation is attributed to the scoped
     * transaction that demanded it. It is that write's own preparation —
     * synchronous inside the transaction's window, and its content is exactly
     * what the scoped write's base already carries — so mutation-epoch
     * observers must count it as this transaction's work. Left unowned, the
     * epoch moved outside the transaction and `captureProjectMutationAuthorization`
     * read the writer's own preparation as a foreign project change: a plugin
     * capture revoked its own execution authority after its handler had run,
     * and the accepted runtime state never reached the document.
     */
    private settleUnscopedPredecessor(attributedTo: object | undefined): void {
        const state = this.state;
        const commitOwner = state.unscopedCommitOwner;
        if (!commitOwner) {
            return;
        }
        const pending = state.pendingWritesByOwner.get(commitOwner);
        if (!pending) {
            return;
        }
        try {
            flushAutomergeStorageWriteOwner(pending.write, attributedTo);
        } catch (error) {
            if (
                error instanceof AutomergeStorageFlushError &&
                error.failure instanceof AutomergeStorageWriteConflictError
            ) {
                throw error.failure;
            }
            throw error;
        }
    }

    private prepareScopedValueAfterPredecessor(
        context: AutomergeStorageWriteContext,
        intendedValue: TData | null,
        intentBase: TData | null,
        metadata: TWriteMetadata | null
    ): TData | null {
        const state = this.state;
        const options = state.options;
        if (!context.scoped) {
            return intendedValue;
        }
        if (state.pendingWritesByOwner.has(context.commitOwner)) {
            return intendedValue;
        }
        const predecessorOwner = state.unscopedCommitOwner;
        if (!predecessorOwner || !state.pendingWritesByOwner.has(predecessorOwner)) {
            return intendedValue;
        }
        this.settleUnscopedPredecessor(context.commitOwner);
        // The snapshot must describe the document the rebase will reconcile
        // over: the settlement may have just added or removed nodes.
        const intentBaseDocumentPresence = this.codec.captureBaseDocumentPresence();
        if (!options?.writeMetadata || !options.rebasePending) {
            return intendedValue;
        }
        if (state.cachedValue === null) {
            return intendedValue;
        }
        const rebased = options.rebasePending({
            baseValue: intentBase,
            pendingValue: intendedValue,
            hydratedValue: state.cachedValue,
            document: state.committedAuthorityDocument,
            metadata,
            flushBaseUnknown: false, // the new intent's base is this settled visible value
            baseDocumentPresence: intentBaseDocumentPresence,
        });
        return this.codec.guardInboundValue(
            this.codec.keepLocalRuntimeState(rebased, intendedValue, { keepLocalRuntimeState: true }),
            'visible'
        );
    }

    private assertWriteAdmissionCurrent(
        context: AutomergeStorageWriteContext,
        admittedProjectionGeneration: number
    ): void {
        const state = this.state;
        const scopedOwnerClosed = context.scoped && !isAutomergeStorageCommitOwnerOpen(context.commitOwner);
        if (state.projectionGeneration !== admittedProjectionGeneration || scopedOwnerClosed) {
            throw new AutomergeStorageWriteConflictError(
                `Automerge storage write admission expired during preparation: ${state.docId}:${state.key}`
            );
        }
    }

    stageAdapterWrite(requestedValue: TData | null, operation: 'set' | 'clear'): void {
        const state = this.state;
        const options = state.options;
        const context = this.getWriteContext();
        const admittedProjectionGeneration = state.projectionGeneration;
        const intentBase = state.cachedValue;
        if (
            operation === 'set' &&
            intentBase !== null &&
            requestedValue !== null &&
            options?.isLocalRuntimeStateUpdate?.({
                currentValue: intentBase,
                nextValue: requestedValue,
            })
        ) {
            this.assertWriteAdmissionCurrent(context, admittedProjectionGeneration);
            this.projection.projectLocalRuntimeUpdate(requestedValue, intentBase);
            this.projection.projectCachedValue(requestedValue, false, { retireDeferred: false });
            return;
        }
        const capturedMetadata = state.metadataJournal.capture(intentBase, requestedValue, operation);
        const scopedValue = this.prepareScopedValueAfterPredecessor(
            context,
            requestedValue,
            intentBase,
            capturedMetadata
        );
        this.assertWriteAdmissionCurrent(context, admittedProjectionGeneration);
        const existingPending = state.pendingWritesByOwner.get(context.commitOwner);
        const pending = existingPending ?? this.createPendingWrite(context, capturedMetadata);
        if (existingPending) {
            pending.metadata = state.metadataJournal.reduce(pending.metadata, capturedMetadata);
        }
        state.cachedValue = scopedValue;
        state.cachedRevision = ++state.nextRevision;
        pending.value = scopedValue;
        pending.revision = state.cachedRevision;
        pending.authoredWithDocumentAuthority = state.hasObservedDocumentAuthority;
    }
}
