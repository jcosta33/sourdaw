import { type ASSET_CHUNK_INTEGRITY_VERSION, type ResumeMetadata } from '../../models/AssetTransferResume';
import { type PeerId } from '../../models/CollaborationTypes';
import { createAssetTransferResumeRepository } from '../../repositories/assetTransferResumeRepository';
import { createDurableAssetRepository, type DurableAssetRepository } from '../../repositories/durableAssetRepository';
import { type PeerConnectionManager } from '../../repositories/peerConnection';

import { type AssetManifest } from './wire';

export type AssetTransferCallbacks = {
    onAssetAvailable: (hash: string) => void;
    onProgress: (hash: string, receivedChunks: number, totalChunks: number) => void;
    /**
     * A solicited transfer ended without producing the asset — rejected chunk,
     * failed integrity check, or a stall past
     * {@link ASSET_TRANSFER_STALL_TIMEOUT_MS}. By the time this fires the hash
     * is no longer outstanding or in flight. The disposition reports whether
     * the scheduler may request it after cooldown or the session has abandoned it.
     */
    onTransferFailed: (hash: string, reason: string, disposition: 'cooldown' | 'abandoned') => void;
};

export type LocalAssetEntry = {
    blob: Blob;
    name: string;
    durable: boolean;
    stagingLeaseIds: Set<string>;
};

export type DurableAssetCacheEntry = Pick<LocalAssetEntry, 'blob' | 'name'>;

export type IncomingTransfer = {
    manifest: AssetManifest;
    peerId: PeerId;
    attemptToken?: string;
    chunks: Map<number, Uint8Array>;
    receivedBitmap: Set<number>;
    pendingIndices: Map<number, symbol>;
    journalReady?: Promise<void>;
};

export type ReceiveAttempt = {
    token: string;
    lifetime: number;
    partial?: IncomingTransfer;
    assembling?: boolean;
    journal?: ResumeMetadata;
    restored?: boolean;
    persistenceUnavailable?: boolean;
    recovery?: Promise<void>;
    localLookupInProgress?: boolean;
    requestIssued?: boolean;
    repairSequence: number;
    badIndices: Map<number, number>;
};

export type ResponseRequest = {
    attemptToken?: string;
    missingChunks?: number[];
    integrityVersion?: typeof ASSET_CHUNK_INTEGRITY_VERSION;
    repairSequence?: number;
};

export type ResponseSlot = { current: ResponseRequest; successor?: ResponseRequest };

export type AssetTransferDurabilityOptions = {
    durableStagingReady?: boolean;
    handoffSourceOwnerIds?: readonly string[];
};

export type AssetTransferState = {
    peerManager: PeerConnectionManager;
    callbacks: AssetTransferCallbacks;
    durableAssets: DurableAssetRepository;
    durableOwnerHandoffSources: Map<string, DurableAssetRepository>;
    ownerId: string;
    unsubscribeInvalidation: (() => void) | null;
    disposed: boolean;
    durableStagingReady: boolean;
    ownerRecoveryPending: boolean;
    protectedStageRecoveryIds: Set<string>;
    /** Serializes every operation whose durable authority is bound to ownerId. */
    ownerOperationTail: Promise<void>;

    /** Session-owned assets retain the live import/peer-transfer contract. */
    localAssets: Map<string, LocalAssetEntry>;
    stagingLeaseHashById: Map<string, string>;
    /** Restartable IndexedDB bytes stay distinct from session staging authority. */
    durableAssetCache: Map<string, DurableAssetCacheEntry>;

    /** Unfinished transport bytes are runtime state, never durable ownership. */
    incomingTransfers: Map<string, IncomingTransfer>;
    receiveAttempts: Map<string, ReceiveAttempt>;
    retainedTransfers: Map<string, { transfer: IncomingTransfer; timer: ReturnType<typeof setTimeout> }>;
    transferLifetime: number;
    resumeAbort: AbortController;
    resumeRepository: ReturnType<typeof createAssetTransferResumeRepository>;
    chunkTails: Map<string, Promise<void>>;
    cleanupByHash: Map<string, Promise<ResumeMetadata | undefined>>;
    journalByHash: Map<string, ResumeMetadata>;

    /**
     * Hashes this peer has actively requested and has not yet resolved. A
     * manifest is only accepted if its hash is in this set, so a remote peer
     * cannot start (and grow) a transfer slot we never asked for
     * (unsolicited-manifest DoS).
     *
     * Membership lasts until the request reaches a terminal state — the asset
     * is assembled, or the transfer is aborted — not merely until a manifest is
     * chosen. Dropping it at manifest time reopened the unsolicited-manifest
     * hole the moment a transfer was abandoned, and left `requestAsset` with no
     * way to tell "already asked, still waiting" from "never asked".
     */
    requestedHashes: Set<string>;

    /**
     * Per-hash stall deadline. Armed when a hash is requested, re-armed on an
     * accepted manifest and on any chunk that added an index the transfer did
     * not already hold, so the timer measures time since the last observable
     * progress rather than total transfer duration. A re-delivered chunk is not
     * progress and deliberately does not restart it.
     */
    stallTimers: Map<string, ReturnType<typeof setTimeout>>;

    /**
     * Earliest wall-clock time each aborted hash may be re-requested.
     *
     * The scheduler calls `requestAsset` on every tick for every missing clip,
     * so the request path has no memory of its own; this is that memory. An
     * entry is written on failure and dropped once the asset resolves.
     */
    retryNotBefore: Map<string, number>;

    /** Failed attempts per hash, counted toward {@link ASSET_REQUEST_MAX_ATTEMPTS}. */
    failedAttempts: Map<string, number>;

    /**
     * Hashes abandoned for the rest of the session after too many failures. A
     * peer can write any string into `clip.assetHash`, so without a terminal
     * state a hash no peer holds re-broadcasts forever.
     */
    abandonedHashes: Set<string>;

    /**
     * Hashes this host is currently serving, per requesting peer.
     *
     * A request is cheap to send and expensive to answer, so identical requests
     * arriving while one is being served are dropped. A new attempt replaces
     * at most one pending successor, served after the current transport await
     * settles. The number of distinct assets one peer may pull at once is capped.
     */
    servingHashesByPeer: Map<PeerId, Map<string, ResponseSlot>>;
};

type CreateAssetTransferStateInput = {
    peerManager: PeerConnectionManager;
    callbacks: AssetTransferCallbacks;
    ownerId: string;
    durableAssets: DurableAssetRepository;
    durabilityOptions: AssetTransferDurabilityOptions;
};

function createAssetTransferState(input: CreateAssetTransferStateInput): AssetTransferState {
    const { peerManager, callbacks, ownerId, durableAssets, durabilityOptions } = input;
    const resumeRepository = createAssetTransferResumeRepository(ownerId);
    const durableOwnerHandoffSources = createHandoffSources(ownerId, durabilityOptions.handoffSourceOwnerIds);
    const state: AssetTransferState = {
        peerManager,
        callbacks,
        durableAssets,
        durableOwnerHandoffSources,
        ownerId,
        unsubscribeInvalidation: null,
        disposed: false,
        durableStagingReady: durabilityOptions.durableStagingReady ?? true,
        ownerRecoveryPending: true,
        protectedStageRecoveryIds: new Set(),
        ownerOperationTail: Promise.resolve(),
        localAssets: new Map(),
        stagingLeaseHashById: new Map(),
        durableAssetCache: new Map(),
        incomingTransfers: new Map(),
        receiveAttempts: new Map(),
        retainedTransfers: new Map(),
        transferLifetime: 0,
        resumeAbort: new AbortController(),
        resumeRepository,
        chunkTails: new Map(),
        cleanupByHash: new Map(),
        journalByHash: new Map(),
        requestedHashes: new Set(),
        stallTimers: new Map(),
        retryNotBefore: new Map(),
        failedAttempts: new Map(),
        abandonedHashes: new Set(),
        servingHashesByPeer: new Map(),
    };
    state.unsubscribeInvalidation = subscribeDurableAssetInvalidation(state);
    return state;
}

function createHandoffSources(
    ownerId: string,
    sourceOwnerIds: readonly string[] | undefined
): Map<string, DurableAssetRepository> {
    const sources = new Map<string, DurableAssetRepository>();
    if (!sourceOwnerIds) {
        return sources;
    }
    for (const sourceOwnerId of new Set(sourceOwnerIds)) {
        if (sourceOwnerId === ownerId) {
            continue;
        }
        sources.set(sourceOwnerId, createDurableAssetRepository(sourceOwnerId));
    }
    return sources;
}

function subscribeDurableAssetInvalidation(state: AssetTransferState): () => void {
    return state.durableAssets.subscribeInvalidation((event) => {
        if (state.disposed) {
            return;
        }
        if (event.ownerId === undefined || event.ownerId === state.ownerId) {
            state.durableAssetCache.delete(event.hash);
        }
    });
}

function disposeAssetTransferState(state: AssetTransferState): void {
    if (state.disposed) {
        return;
    }
    state.disposed = true;
    invalidateUnfinishedTransfers(state);
    state.localAssets.clear();
    state.stagingLeaseHashById.clear();
    state.durableAssetCache.clear();
    state.unsubscribeInvalidation?.();
    state.unsubscribeInvalidation = null;
}

function invalidateUnfinishedTransfers(state: AssetTransferState): void {
    state.transferLifetime++;
    state.resumeAbort.abort();
    state.resumeAbort = new AbortController();
    state.chunkTails.clear();
    state.journalByHash.clear();
    for (const partial of state.retainedTransfers.values()) {
        clearTimeout(partial.timer);
    }
    state.retainedTransfers.clear();
    state.receiveAttempts.clear();
    for (const timer of state.stallTimers.values()) {
        clearTimeout(timer);
    }
    state.stallTimers.clear();
    state.incomingTransfers.clear();
    state.requestedHashes.clear();
    state.retryNotBefore.clear();
    state.failedAttempts.clear();
    state.abandonedHashes.clear();
    state.servingHashesByPeer.clear();
}

export const transferState = Object.freeze({
    createAssetTransferState,
    subscribeDurableAssetInvalidation,
    disposeAssetTransferState,
    invalidateUnfinishedTransfers,
});
