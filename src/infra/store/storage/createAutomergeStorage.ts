import { AutomergeStorageAdapterAuthority } from './automergeStorageAdapterAuthority';
import { AutomergeStorageSlotCodec } from './automergeStorageAdapterCodec';
import { AutomergeStorageAdapterHydration } from './automergeStorageAdapterHydration';
import { AutomergeStorageAdapterPreparedSet } from './automergeStorageAdapterPreparedSet';
import { AutomergeStorageAdapterProjection } from './automergeStorageAdapterProjection';
import { createAutomergeStorageAdapterState } from './automergeStorageAdapterState';
import { AutomergeStorageAdapterWrites } from './automergeStorageAdapterWrites';
import {
    registerAutomergeStorageInboundSanitizer,
    findAutomergeStorageRawProjectionLosses,
} from './automergeStorageInboundSanitizers';
import {
    clonePreviewValue,
    createAutomergeStoragePreview,
    getActiveAutomergeStoragePreview,
    registerAutomergeStorageDecoderStateSwap,
} from './automergeStoragePreview';
import {
    appendAutomergeStoragePublicationMetadata,
    captureAutomergeStorageMutationAuthority,
    captureAutomergeStoragePreparationScope,
    captureAutomergeStorageTransactionScope,
    capturePendingAutomergeStorageDurableWrites,
    configureAutomergeStoragePort,
    countPendingAutomergeStorageWrites,
    flushAutomergeStorageWriteOwner,
    flushAutomergeStorageWrites,
    getCurrentAutomergeStorageMutationOwner,
    hasForeignPendingAutomergeStorageWrites,
    hasForeignPendingWritesForOwner,
    hasOwnedPendingAutomergeStorageWrites,
    isAutomergeStorageMutationOwned,
    registerAutomergeStorageProjection,
    resetAutomergeStorageProjections,
    runOutsideAutomergeStoragePublisherScope,
    runWithAutomergeStorageTransaction,
    waitForAutomergeSnapshotTransaction,
} from './automergeStorageRuntime';
import { collectPendingViewMetadata } from './projectAutomergeStorageView';

import type { AutomergeStorageSlotCodec as CodecOwner } from './automergeStorageAdapterCodec';
import type { AutomergeStorageAdapterHydration as HydrationOwner } from './automergeStorageAdapterHydration';
import type { AutomergeStorageAdapterPreparedSet as PreparedSetOwner } from './automergeStorageAdapterPreparedSet';
import type { AutomergeStorageAdapterProjection as ProjectionOwner } from './automergeStorageAdapterProjection';
import type { AutomergeStorageAdapterState } from './automergeStorageAdapterState';
import type { AutomergeStorageAdapterWrites as WritesOwner } from './automergeStorageAdapterWrites';
import type {
    AutomergeStorageAdapter,
    AutomergeStorageOptions,
    AutomergeStoragePreparationOptions,
} from './automergeStorageTypes';
import type { StorageHydrateOptions } from './types';

export { findAutomergeStorageRawProjectionLosses, createAutomergeStoragePreview };
export {
    appendAutomergeStoragePublicationMetadata,
    captureAutomergeStorageMutationAuthority,
    captureAutomergeStoragePreparationScope,
    captureAutomergeStorageTransactionScope,
    capturePendingAutomergeStorageDurableWrites,
    configureAutomergeStoragePort,
    countPendingAutomergeStorageWrites,
    flushAutomergeStorageWrites,
    getCurrentAutomergeStorageMutationOwner,
    hasForeignPendingAutomergeStorageWrites,
    hasForeignPendingWritesForOwner,
    hasOwnedPendingAutomergeStorageWrites,
    isAutomergeStorageMutationOwned,
    resetAutomergeStorageProjections,
    runOutsideAutomergeStoragePublisherScope,
    runWithAutomergeStorageTransaction,
    waitForAutomergeSnapshotTransaction,
};
export { AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY } from './automergeStorageProtocolTypes';
export {
    AutomergeStorageSnapshotTransactionBlockedError,
    AutomergeStorageTransactionCommittedError,
    AutomergeStorageTransactionValidationError,
    AutomergeStorageWriteConflictError,
} from './automergeStorageErrors';
export type {
    AutomergeStorageAdapter,
    AutomergeStorageDecoderState,
    AutomergeStoragePreparationOptions,
    AutomergeStoragePreview,
} from './automergeStorageTypes';

type AutomergeStorageAdapterContext<TData, TWriteMetadata> = {
    docId: string;
    key: string;
    options: AutomergeStorageOptions<TData, TWriteMetadata> | undefined;
    state: AutomergeStorageAdapterState<TData, TWriteMetadata>;
    codec: CodecOwner<TData, TWriteMetadata>;
    projection: ProjectionOwner<TData, TWriteMetadata>;
    hydration: HydrationOwner<TData, TWriteMetadata>;
    writes: WritesOwner<TData, TWriteMetadata>;
    preparedSet: PreparedSetOwner<TData, TWriteMetadata>;
};

function createAutomergeStorageWriteOperations<TData, TWriteMetadata>(
    context: AutomergeStorageAdapterContext<TData, TWriteMetadata>
) {
    const { state, preparedSet } = context;
    return {
        prepareSet(
            scope: object | undefined,
            requestedValue: TData,
            stageValue?: (value: TData) => void,
            preparationOptions?: AutomergeStoragePreparationOptions
        ) {
            return preparedSet.prepareSet(scope, requestedValue, stageValue, preparationOptions);
        },

        flushPendingUnscopedWrite(): void {
            const commitOwner = state.unscopedCommitOwner;
            if (!commitOwner) {
                return;
            }
            const pending = state.pendingWritesByOwner.get(commitOwner);
            if (pending) {
                flushAutomergeStorageWriteOwner(pending.write);
            }
        },

        readOwnPendingWriteMetadata(): TWriteMetadata | null {
            // A preview keeps its own journal, confined to that preview: its writes never reach
            // the real pending journal.
            const preview = getActiveAutomergeStoragePreview();
            if (preview) {
                return (preview.metadata.get(state.previewIdentity) ?? null) as TWriteMetadata | null;
            }
            const owner = getCurrentAutomergeStorageMutationOwner() ?? state.unscopedCommitOwner;
            if (!owner) {
                return null;
            }
            return state.pendingWritesByOwner.get(owner)?.metadata ?? null;
        },

        readPendingWriteMetadata(): readonly TWriteMetadata[] {
            const preview = getActiveAutomergeStoragePreview();
            if (preview) {
                const previewJournal = (preview.metadata.get(state.previewIdentity) ?? null) as TWriteMetadata | null;
                return previewJournal === null ? [] : [previewJournal];
            }
            const scopedOwner = getCurrentAutomergeStorageMutationOwner();
            return collectPendingViewMetadata(state.pendingWritesByOwner, scopedOwner, state.unscopedCommitOwner);
        },
    };
}

function createAutomergeStorageInboundOperations<TData, TWriteMetadata>(
    context: AutomergeStorageAdapterContext<TData, TWriteMetadata>
) {
    const { docId, key, options, state, codec } = context;
    return {
        registerInboundSanitizer(sanitize: (value: unknown) => unknown): void {
            const fromCrdt = options?.fromCrdt;
            registerAutomergeStorageInboundSanitizer(docId, key, {
                discardsRaw: options?.discardsRaw ?? ((raw) => raw),
                ownsCrdtEncoding: options?.ownsCrdtEncoding ?? (() => false),
                sanitize: (value) => sanitize(fromCrdt ? fromCrdt(value as TData) : value),
            });
        },

        registerInboundProjector(
            project: (input: { value: TData | null; purpose: 'baseline' | 'visible' }) => TData | null
        ): void {
            state.inboundProjector = project;
            const visiblePending = [...state.pendingWritesByOwner.values()].find(
                (pending) => pending.revision === state.cachedRevision
            );
            if (!visiblePending || state.committedCacheValue === null) {
                return;
            }
            const generation = state.projectionGeneration;
            const projectionEpoch = state.acceptedAuthorityEpoch;
            const guardedBaseline = codec.guardInboundValue(
                codec.mergePartialAuthority(state.cachedValue, state.committedCacheValue),
                'baseline'
            );
            if (
                state.projectionGeneration !== generation ||
                state.acceptedAuthorityEpoch !== projectionEpoch ||
                state.pendingWritesByOwner.get(visiblePending.write.commitOwner) !== visiblePending
            ) {
                return;
            }
            if (!Object.is(state.committedCacheValue, guardedBaseline)) {
                state.sameHeads.clear();
            }
            state.committedCacheValue = guardedBaseline;
        },
    };
}

function createAutomergeStorageValueOperations<TData, TWriteMetadata>(
    context: AutomergeStorageAdapterContext<TData, TWriteMetadata>
) {
    const { state, codec, projection, hydration } = context;
    return {
        get(): TData | null {
            const preview = getActiveAutomergeStoragePreview();
            if (preview) {
                return codec.getPreviewValue(preview);
            }
            return state.cachedValue;
        },

        set(value: TData | null): void {
            const preview = getActiveAutomergeStoragePreview();
            if (preview) {
                codec.setPreviewValue(preview, value, 'set');
                return;
            }
            context.writes.stageAdapterWrite(value, 'set');
        },

        clear(): void {
            const preview = getActiveAutomergeStoragePreview();
            if (preview) {
                codec.setPreviewValue(preview, null, 'clear');
                return;
            }
            context.writes.stageAdapterWrite(null, 'clear');
        },

        /**
         * The document is a wire format shared with peers that may run
         * different builds, and row validators here are structural and
         * version-blind — no protocol version is negotiated anywhere in the
         * sync layer. A peer whose validator still requires a field a newer
         * build removed rejects every row that lacks it. Refusing to surface
         * those rows is right; writing the refusal back is not, because the
         * deletion then propagates to peers that read them fine.
         *
         * A sanitized value replaces the visible pending projection when one
         * exists; otherwise it corrects the committed projection baseline.
         * It never authors shared truth. Every revision counter is deliberately
         * left where it was:
         *
         * - `lastHydratedJson` / `lastHydratedHeads` describe the document,
         *   which has not changed.
         * - `committedCacheRevision` and `committedSetRevision` mean "a commit
         *   landed and superseded older writes". No commit landed here.
         *   Advancing `committedSetRevision` in particular makes
         *   `preparePendingWrite`'s supersede guard abandon an unflushed local
         *   edit that nothing actually superseded — the store would keep
         *   showing a value the document never received.
         *
         * The visible pending write needs correcting rather than outranking.
         * The registered projector guards document authority during hydrate
         * and committed terminal reads. `setProjected` remains the compatibility
         * path for constructor projection and adapters that cannot register that
         * guard. Hydrate can also blend document data into an in-flight write
         * (`{ ...pendingValue, ...crdtData }`); that visible blend takes the
         * projector verdict before it can flush.
         *
         * So the pending whose value the sanitizer just examined — the visible
         * one, which is what `get()` returned — takes the verdict. That
         * corrects an injection `hydrate` made; it does not author a write, and
         * a pending nothing rebased still carries exactly what its use case
         * set.
         *
         * If you are adding a sanitizer, know what this relies on. It is
         * reached only when a sanitizer returns a value that is not reference-
         * identical to its input, so a sanitizer that short-circuits on accept
         * (`if (is_exact_X(value)) { return value; }`) keeps clean hydrates off
         * this path entirely. One that always rebuilds reaches it on *every*
         * hydrate, and this correction is deliberately blunt: it does not check
         * whether the rebase actually blended the visible pending or merely
         * touched its revision, and it does not exempt a scoped transactional
         * write. Those distinctions do not matter while clean values never get
         * here — give a new sanitizer the accept path and keep it that way.
         */
        setProjected(value: TData | null, options?: { readonly retireDeferredBaseline?: boolean }): void {
            const preview = getActiveAutomergeStoragePreview();
            if (preview) {
                preview.values.set(state.previewIdentity, clonePreviewValue(value));
                return;
            }
            projection.projectCachedValue(value, true, {
                retireDeferred: options?.retireDeferredBaseline === true,
            });
        },

        isSupported(): boolean {
            return true;
        },

        isIsolated(): boolean {
            return getActiveAutomergeStoragePreview() !== null;
        },

        subscribe(listener: () => void): () => void {
            state.deferredChangeListeners.add(listener);
            return () => {
                state.deferredChangeListeners.delete(listener);
            };
        },

        hydrate(options?: StorageHydrateOptions): boolean {
            return hydration.hydrate(options);
        },
    };
}

/**
 * A storage adapter that persists store state in an Automerge CRDT document.
 *
 * Each store gets a dedicated key within an Automerge document.
 * Writes go through the automergeRepository, which handles change tracking
 * and sync. Reads come from a fast in-memory cache.
 *
 * Use `toCrdt` to strip ephemeral fields that shouldn't be persisted or
 * synced (e.g. `isPlaying`, `playheadPosition` on the transport store).
 *
 * ## CRDT write batching
 *
 * `set()` updates the in-memory cache immediately (so the UI stays responsive).
 * The actual Automerge `changeDoc()` write is deferred to the next animation
 * frame via `requestAnimationFrame`. This collapses rapid burst updates (knob
 * sweeps, fader drags, clip moves) into a single CRDT mutation per frame.
 *
 * ## Automerge v3 constraints handled here
 *
 * Values read from an Automerge doc are Proxy objects. Automerge rejects
 * re-inserting a proxy into a `change()` call. It also rejects `undefined`
 * values. `toDocSafe()` strips both via a JSON round-trip.
 */
export const createAutomergeStorage = <TData, TWriteMetadata = never>(
    docId: string,
    key: string,
    options?: AutomergeStorageOptions<TData, TWriteMetadata>
): AutomergeStorageAdapter<TData, TWriteMetadata> => {
    const state = createAutomergeStorageAdapterState(docId, key, options);
    const codec = new AutomergeStorageSlotCodec({ state, options });
    const projection = new AutomergeStorageAdapterProjection({ state, codec });
    const authority = new AutomergeStorageAdapterAuthority({ state, codec, projection });
    const hydration = new AutomergeStorageAdapterHydration({ state, codec, authority, projection });
    const writes = new AutomergeStorageAdapterWrites({ state, codec, authority, projection });
    const preparedSet = new AutomergeStorageAdapterPreparedSet({ state, codec, writes });
    const context: AutomergeStorageAdapterContext<TData, TWriteMetadata> = {
        docId,
        key,
        options,
        state,
        codec,
        projection,
        hydration,
        writes,
        preparedSet,
    };

    const adapter: AutomergeStorageAdapter<TData, TWriteMetadata> = {
        ...createAutomergeStorageWriteOperations(context),
        ...createAutomergeStorageInboundOperations(context),
        ...createAutomergeStorageValueOperations(context),
    };

    registerAutomergeStorageProjection({ docId, resetProjection: () => authority.resetProjection() });
    if (options?.decoderState) {
        registerAutomergeStorageDecoderStateSwap(options.decoderState);
    }

    return adapter;
};
