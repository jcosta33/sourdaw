import { logger } from '#/infra/logger/appLogger';

import { detachAutomergeJsonValue } from './automergeStorageJsonValue';
import {
    type AutomergeStoragePort,
    type AutomergeStorageReadableDoc,
    type ClaimedAutomergeStorageWrite,
    type PendingAutomergeStorageWrite,
    type PreparedStorageCandidate,
} from './automergeStorageProtocolTypes';
import { releaseAutomergeStoragePendingWrite } from './automergeStorageRuntime';
import {
    createAutomergeStorageWriteMetadataJournal,
    type AutomergeStorageWriteMetadataJournal,
} from './automergeStorageWriteMetadata';
import { isSupersededUnscopedPending } from './rebaseAdapterPendingWrites';
import { type CrdtSlotPresence } from './reconcileCrdtSlot';
import {
    canUseSameHeadsStorageFastPath,
    createSameHeadsBaselineTracker,
    type SameHeadsBaselineTracker,
} from './reconcileSameHeadsSlot';

import type { AutomergeStorageOptions } from './automergeStorageTypes';

export type AdapterPendingWrite<TData, TWriteMetadata> = {
    authoredWithDocumentAuthority: boolean;
    /**
     * The base-capture snapshot of the document slot — `getDoc`, never
     * the cache. The reconcile's absence law reads it: a node the
     * document lacks that this snapshot also lacked is the writer's own
     * stranded seed and lands; a node the snapshot held is a peer's newer
     * deletion and stands. Refreshed at every re-anchor of `baseValue`
     * below, so the two always describe the same moment.
     */
    baseDocumentPresence: CrdtSlotPresence | undefined;
    baseDocumentHeads: readonly string[] | null;
    baseValue: TData | null;
    /**
     * Whether the base fails to describe the document this write will
     * flush against — a port swap invalidated it, or it was derived from a
     * retained deferred baseline no document ever held. The flush then claims
     * `baseValue: null` — every field is its delta and no absence is
     * decided — while the pending's own `baseValue` stands untouched: it
     * is the provenance the three-way rebase attributes this writer's
     * delta with (#3183), and nulling it would recast document content
     * the pending merely absorbed as this writer's edit (#4962). Cleared
     * wherever the base is re-anchored beside a fresh presence snapshot,
     * the instant it again describes the document it will flush against.
     */
    flushBaseUnknown: boolean;
    metadata: TWriteMetadata | null;
    message: string | undefined;
    rafId: number | null;
    revision: number;
    scoped: boolean;
    snapshotWaitToken: object | null;
    value: TData | null;
    write: PendingAutomergeStorageWrite;
    claimedExecution: ClaimedAutomergeStorageWrite | null;
    prepared?: { candidate: PreparedStorageCandidate; matches(): boolean; port: AutomergeStoragePort };
};

export type InFlightCommittedLocal<TData, TWriteMetadata> = {
    readonly execution: ClaimedAutomergeStorageWrite;
    readonly pending: AdapterPendingWrite<TData, TWriteMetadata>;
    readonly generation: number;
    readonly projectionEpoch: number;
};

/**
 * One adapter's explicit mutable state. It is the single holder of the
 * adapter's pending-intent map, committed/cache authority, revisions, epochs,
 * same-heads baseline, pending projection and decoder state; the codec,
 * pending-write and authority owners transition it but keep no parallel
 * copies.
 */
export type AutomergeStorageAdapterState<TData, TWriteMetadata> = {
    readonly docId: string;
    readonly key: string;
    readonly options: AutomergeStorageOptions<TData, TWriteMetadata> | undefined;
    readonly toDocSafe: <TValue>(value: TValue) => TValue;
    readonly metadataJournal: AutomergeStorageWriteMetadataJournal<TData, TWriteMetadata>;
    readonly sameHeads: SameHeadsBaselineTracker;
    readonly previewIdentity: object;
    readonly pendingWritesByOwner: Map<object, AdapterPendingWrite<TData, TWriteMetadata>>;
    readonly deferredChangeListeners: Set<() => void>;
    cachedValue: TData | null;
    committedCacheValue: TData | null;
    /**
     * Whether `committedCacheValue` is a retained deferred baseline (#4109) —
     * a value no document ever received — rather than committed or hydrated
     * authority. Cleared wherever genuine authority replaces the baseline.
     */
    committedCacheIsDeferred: boolean;
    committedCacheRevision: number;
    absencePresentation: 'null' | 'default';
    committedSlotPresent: boolean;
    projectionGeneration: number;
    acceptedAuthorityEpoch: number;
    inFlightCommittedLocal: InFlightCommittedLocal<TData, TWriteMetadata> | null;
    inboundProjector: ((input: { value: TData | null; purpose: 'baseline' | 'visible' }) => TData | null) | undefined;
    // Slot absence is still authoritative once hydrate has observed a document.
    // Keep that fact separate from revision counters, which only advance for a
    // present slot, a local commit, or an explicit projection reset.
    hasObservedDocumentAuthority: boolean;
    committedSetRevision: number;
    cachedRevision: number;
    nextRevision: number;
    unscopedCommitOwner: object | undefined;
    lastHydratedJson: string | null;
    lastHydratedHeads: string | null;
    // The read-only document that supplied the committed baseline. A settled
    // predecessor must not pair that baseline with a later global document read.
    committedAuthorityDocument: AutomergeStorageReadableDoc | undefined;
};

export function createAutomergeStorageAdapterState<TData, TWriteMetadata>(
    docId: string,
    key: string,
    options: AutomergeStorageOptions<TData, TWriteMetadata> | undefined
): AutomergeStorageAdapterState<TData, TWriteMetadata> {
    const toDocSafe = <TValue>(value: TValue): TValue => detachAutomergeJsonValue(value);

    return {
        docId,
        key,
        options,
        toDocSafe,
        metadataJournal: createAutomergeStorageWriteMetadataJournal<TData, TWriteMetadata>(
            options?.writeMetadata,
            toDocSafe
        ),
        sameHeads: createSameHeadsBaselineTracker(canUseSameHeadsStorageFastPath(options)),
        previewIdentity: Object.freeze({}),
        pendingWritesByOwner: new Map(),
        deferredChangeListeners: new Set(),
        cachedValue: null,
        committedCacheValue: null,
        committedCacheIsDeferred: false,
        committedCacheRevision: 0,
        absencePresentation: 'null',
        committedSlotPresent: false,
        projectionGeneration: 0,
        acceptedAuthorityEpoch: 0,
        inFlightCommittedLocal: null,
        inboundProjector: undefined,
        hasObservedDocumentAuthority: false,
        committedSetRevision: 0,
        cachedRevision: 0,
        nextRevision: 0,
        unscopedCommitOwner: undefined,
        lastHydratedJson: null,
        lastHydratedHeads: null,
        committedAuthorityDocument: undefined,
    };
}

/**
 * Both compares above answer "is the document what the store last
 * projected?", which holds only while the committed value is still that
 * projection. A local commit or a settled conflict replaces it with a
 * fresher read of the document, and a deferred write replaces it with a
 * value the document never held, so each forgets the last hydrate: the
 * document handed back later (a branch switched back to) can match the
 * remembered one while the store holds something else.
 */
export function forgetLastHydratedDocument<TData, TWriteMetadata>(
    state: AutomergeStorageAdapterState<TData, TWriteMetadata>
): void {
    state.lastHydratedJson = null;
    state.lastHydratedHeads = null;
}

export function notifyDeferredChange<TData, TWriteMetadata>(
    state: AutomergeStorageAdapterState<TData, TWriteMetadata>
): void {
    for (const listener of [...state.deferredChangeListeners]) {
        try {
            listener();
        } catch (error) {
            logger.warn('[AutomergeStorage] deferred-change listener failed:', error);
        }
    }
}

/**
 * Remove one pending write from the state owner's registry and from the
 * runtime's flush boundary. Returns false when a newer pending already owns
 * the slot.
 */
export function releaseAdapterPendingWrite<TData, TWriteMetadata>(
    state: AutomergeStorageAdapterState<TData, TWriteMetadata>,
    pending: AdapterPendingWrite<TData, TWriteMetadata>
): boolean {
    if (state.pendingWritesByOwner.get(pending.write.commitOwner) !== pending) {
        return false;
    }
    if (pending.rafId !== null) {
        cancelAnimationFrame(pending.rafId);
        pending.rafId = null;
    }
    pending.prepared?.candidate.discard();
    releaseAutomergeStoragePendingWrite(pending.write);
    state.pendingWritesByOwner.delete(pending.write.commitOwner);
    pending.claimedExecution = null;
    pending.snapshotWaitToken = null;
    if (state.unscopedCommitOwner === pending.write.commitOwner) {
        state.unscopedCommitOwner = undefined;
    }
    return true;
}

export function releaseUnclaimedSupersededPendings<TData, TWriteMetadata>(
    state: AutomergeStorageAdapterState<TData, TWriteMetadata>,
    revision: number
): void {
    for (const pending of Array.from(state.pendingWritesByOwner.values())) {
        if (pending.claimedExecution === null && isSupersededUnscopedPending(pending, revision)) {
            releaseAdapterPendingWrite(state, pending);
        }
    }
}

/** Pick this owner's local view for a committed write while another owner may already be visible. */
export function selectAuthorityLocalValue<TData, TWriteMetadata>(
    state: AutomergeStorageAdapterState<TData, TWriteMetadata>,
    pending: AdapterPendingWrite<TData, TWriteMetadata>
): TData | null {
    const options = state.options;
    if (options?.preserveLocalRuntimeStateOnRecompute) {
        return pending.value;
    }
    if (options?.projectLocalRuntimeUpdatesAcrossOwners) {
        if (state.committedCacheRevision > pending.revision) {
            return state.committedCacheValue;
        }
        if (state.cachedRevision > state.committedCacheRevision && state.cachedRevision !== pending.revision) {
            return pending.value;
        }
    }
    return state.cachedValue;
}
