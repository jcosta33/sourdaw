import { logger } from '#/infra/logger/appLogger';
import { resolveMappedLibraryAssetCandidate } from '#/modules/SampleLibrary/useCases';
import { base64ToBytes, bytesToBase64 } from '#/utils/base64';

import {
    ASSET_CHUNK_INTEGRITY_VERSION,
    type ResumeAuthority,
    type ResumeMetadata,
} from '../models/AssetTransferResume';
import {
    ASSET_CHUNK_SIZE,
    ASSET_REQUEST_MAX_ATTEMPTS,
    ASSET_REQUEST_RETRY_COOLDOWN_MS,
    MAX_ASSET_CHUNK_SIZE,
    MAX_ASSET_MIME_LEN,
    MAX_ASSET_NAME_LEN,
    MAX_ASSET_SIZE,
    MAX_CONCURRENT_ASSET_RESPONSES_PER_PEER,
    MIN_ASSET_CHUNK_SIZE,
    type PeerId,
    type PeerMessage,
} from '../models/CollaborationTypes';
import { DOC_ID_ASSET } from '../models/SyncChannelConstants';
import { createAssetTransferResumeRepository } from '../repositories/assetTransferResumeRepository';
import { durableAssetOwnerResolution } from '../repositories/durableAssetOwnerResolution';
import {
    createDurableAssetRepository,
    DEFAULT_STAGE_RECOVERY_PREFIX,
    type DurableAssetFailure,
    type DurableAssetRepository,
    type DurableAssetCommitProof,
    type DurableAssetRecoveryFence,
    type PromoteStagedAssetResult,
    type RebindDurableAssetOwnerResult,
    type ReleaseOwnedAssetResult,
    type ReleaseStagedAssetResult,
    type ReleaseStagedAssetsResult,
    type ReopenDurableAssetResult,
    type ReopenStagedAssetResult,
    type StagedAssetBinding,
} from '../repositories/durableAssetRepository';
import { type PeerConnectionManager } from '../repositories/peerConnection';

import { durableAssetCommitProof } from './configureDurableAssetCommitProof';

function getDefaultStageRecoveryId(leaseId: string): string {
    return `${DEFAULT_STAGE_RECOVERY_PREFIX}${leaseId}`;
}

/**
 * How long a solicited transfer may go without progress before it is abandoned.
 *
 * The window covers both stalls with the same clock: waiting for the manifest
 * after a request, and waiting for the next chunk once chunks are flowing. A
 * transfer that never completes must release its partial state rather than pin
 * it for the rest of the session — the receiver has no other signal that the
 * sending peer died mid-stream.
 */
export const ASSET_TRANSFER_STALL_TIMEOUT_MS = 30_000;

export type AssetManifest = {
    hash: string;
    size: number;
    chunkSize: number;
    chunkCount: number;
    name: string;
    mime: string;
    integrityVersion?: typeof ASSET_CHUNK_INTEGRITY_VERSION;
};

type AttemptToken = { attemptToken?: string };

type IncomingTransfer = {
    manifest: AssetManifest;
    peerId: PeerId;
    attemptToken?: string;
    chunks: Map<number, Uint8Array>;
    receivedBitmap: Set<number>;
    pendingIndices: Map<number, symbol>;
    journalReady?: Promise<void>;
};

type ReceiveAttempt = {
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

type ResponseRequest = {
    attemptToken?: string;
    missingChunks?: number[];
    integrityVersion?: typeof ASSET_CHUNK_INTEGRITY_VERSION;
    repairSequence?: number;
};
type ResponseSlot = { current: ResponseRequest; successor?: ResponseRequest };

type AssetControlMessage = (
    | { type: 'asset.request'; hash: string; missingChunks: number[]; integrityVersion?: 1; repairSequence?: number }
    | { type: 'asset.manifest'; manifest: AssetManifest }
    | { type: 'asset.chunk'; hash: string; index: number; data: string; digest?: string; repairSequence?: number }
) &
    AttemptToken;

type AssetTransferCallbacks = {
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

type LocalAssetEntry = {
    blob: Blob;
    name: string;
    durable: boolean;
    stagingLeaseIds: Set<string>;
};

type DurableAssetCacheEntry = Pick<LocalAssetEntry, 'blob' | 'name'>;

// Reserve durable operations when called, not when a per-instance predecessor
// settles, so a handoff cannot overtake staging already accepted by any transfer.
let durableOwnerOperationTail: Promise<void> = Promise.resolve();

function runDurableOwnerOperation<Result>(operation: () => Promise<Result>): Promise<Result> {
    const task = durableOwnerOperationTail.then(operation);
    durableOwnerOperationTail = task.then(
        () => undefined,
        () => undefined
    );
    return task;
}

// A pending confirmation outlives the transport object that happened to stage
// its bytes. Keep one live owner per exact default recovery until that caller
// promotes or releases it. A renderer restart clears this process registry, so
// abandoned stages still follow durable default-release recovery on startup.
const liveStageRecoveryOwnerById = new Map<string, string>();

function protectLiveStageRecovery(ownerId: string, recoveryId: string): void {
    if (!liveStageRecoveryOwnerById.has(recoveryId)) {
        liveStageRecoveryOwnerById.set(recoveryId, ownerId);
    }
}

function releaseLiveStageRecovery(recoveryId: string): void {
    liveStageRecoveryOwnerById.delete(recoveryId);
}

function getLiveStageRecoveries(ownerId: string): ReadonlySet<string> {
    return new Set(
        [...liveStageRecoveryOwnerById.entries()].flatMap(([recoveryId, protectedOwnerId]) =>
            protectedOwnerId === ownerId ? [recoveryId] : []
        )
    );
}

function rebindLiveStageRecoveries(previousOwnerId: string, nextOwnerId: string): void {
    for (const [recoveryId, protectedOwnerId] of liveStageRecoveryOwnerById) {
        if (protectedOwnerId === previousOwnerId) {
            liveStageRecoveryOwnerById.set(recoveryId, nextOwnerId);
        }
    }
}

type AssetTransferDurabilityOptions = {
    durableStagingReady?: boolean;
    handoffSourceOwnerIds?: readonly string[];
};

type DurableOwnerHandoffSourceProgress = {
    previousOwnerId: string;
    status: 'pending' | 'committed';
    reboundHashes: string[];
};

type DurableOwnerHandoffProgress = {
    targetOwnerId: string;
    sources: DurableOwnerHandoffSourceProgress[];
};

type DurableOwnerHandoffSettlement =
    | { status: 'committed'; phase: 'commit'; progress: DurableOwnerHandoffProgress }
    | { status: 'aborted'; phase: 'abort'; progress: DurableOwnerHandoffProgress }
    | {
          status: 'retry-required';
          phase: 'commit' | 'abort';
          error: unknown;
          progress: DurableOwnerHandoffProgress;
      };

type PreparedDurableOwnerHandoff = {
    status: 'prepared' | 'retry-required';
    phase: 'pending' | 'abort';
    previousOwnerId: string;
    ownerId: string;
    progress: DurableOwnerHandoffProgress;
    error?: unknown;
    commit: () => Promise<DurableOwnerHandoffSettlement>;
    abort: () => Promise<DurableOwnerHandoffSettlement>;
};

type DurableOwnerRecoveryAuthority = {
    readonly ownerId: string;
    readonly isCurrent: () => boolean;
    readonly signal: AbortSignal;
};

type DurableAssetStageOptions = {
    protectAcrossTransfer?: boolean;
};

class DurableOwnerRecoveryCancelled extends Error {}

/**
 * Content-addressed asset transfer over WebRTC data channels.
 *
 * Assets are identified by BLAKE3 hash (or SHA-256 as fallback in browser).
 * Transfer is chunked with bitmap-based resume.
 */
export class AssetTransfer {
    private peerManager: PeerConnectionManager;
    private callbacks: AssetTransferCallbacks;
    private durableAssets: DurableAssetRepository;
    private readonly durableOwnerHandoffSources: Map<string, DurableAssetRepository>;
    private ownerId: string;
    private unsubscribeInvalidation: (() => void) | null;
    private disposed = false;
    private durableStagingReady: boolean;
    private ownerRecoveryPending = true;
    private readonly protectedStageRecoveryIds = new Set<string>();
    /** Serializes every operation whose durable authority is bound to ownerId. */
    private ownerOperationTail = Promise.resolve();

    /** Session-owned assets retain the live import/peer-transfer contract. */
    private localAssets = new Map<string, LocalAssetEntry>();
    private stagingLeaseHashById = new Map<string, string>();
    /** Restartable IndexedDB bytes stay distinct from session staging authority. */
    private durableAssetCache = new Map<string, DurableAssetCacheEntry>();

    /** Unfinished transport bytes are runtime state, never durable ownership. */
    private incomingTransfers = new Map<string, IncomingTransfer>();
    private receiveAttempts = new Map<string, ReceiveAttempt>();
    private retainedTransfers = new Map<string, { transfer: IncomingTransfer; timer: ReturnType<typeof setTimeout> }>();
    private transferLifetime = 0;
    private resumeAbort = new AbortController();
    private resumeRepository: ReturnType<typeof createAssetTransferResumeRepository>;
    private chunkTails = new Map<string, Promise<void>>();
    private cleanupByHash = new Map<string, Promise<ResumeMetadata | undefined>>();
    private journalByHash = new Map<string, ResumeMetadata>();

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
    private requestedHashes = new Set<string>();

    /**
     * Per-hash stall deadline. Armed when a hash is requested, re-armed on an
     * accepted manifest and on any chunk that added an index the transfer did
     * not already hold, so the timer measures time since the last observable
     * progress rather than total transfer duration. A re-delivered chunk is not
     * progress and deliberately does not restart it.
     */
    private stallTimers = new Map<string, ReturnType<typeof setTimeout>>();

    /**
     * Earliest wall-clock time each aborted hash may be re-requested.
     *
     * The scheduler calls `requestAsset` on every tick for every missing clip,
     * so the request path has no memory of its own; this is that memory. An
     * entry is written on failure and dropped once the asset resolves.
     */
    private retryNotBefore = new Map<string, number>();

    /** Failed attempts per hash, counted toward {@link ASSET_REQUEST_MAX_ATTEMPTS}. */
    private failedAttempts = new Map<string, number>();

    /**
     * Hashes abandoned for the rest of the session after too many failures. A
     * peer can write any string into `clip.assetHash`, so without a terminal
     * state a hash no peer holds re-broadcasts forever.
     */
    private abandonedHashes = new Set<string>();

    /**
     * Hashes this host is currently serving, per requesting peer.
     *
     * A request is cheap to send and expensive to answer, so identical requests
     * arriving while one is being served are dropped. A new attempt replaces
     * at most one pending successor, served after the current transport await
     * settles. The number of distinct assets one peer may pull at once is capped.
     */
    private servingHashesByPeer = new Map<PeerId, Map<string, ResponseSlot>>();

    constructor(
        peerManager: PeerConnectionManager,
        callbacks: AssetTransferCallbacks,
        ownerId: string,
        durableAssets: DurableAssetRepository = createDurableAssetRepository(ownerId),
        durabilityOptions: AssetTransferDurabilityOptions = {}
    ) {
        this.peerManager = peerManager;
        this.callbacks = callbacks;
        this.ownerId = ownerId;
        this.resumeRepository = createAssetTransferResumeRepository(ownerId);
        this.durableAssets = durableAssets;
        this.durableOwnerHandoffSources = new Map(
            [...new Set(durabilityOptions.handoffSourceOwnerIds ?? [])]
                .filter((sourceOwnerId) => sourceOwnerId !== ownerId)
                .map((sourceOwnerId) => [sourceOwnerId, createDurableAssetRepository(sourceOwnerId)])
        );
        this.durableStagingReady = durabilityOptions.durableStagingReady ?? true;
        this.unsubscribeInvalidation = durableAssets.subscribeInvalidation((event) => {
            if (this.disposed) {
                return;
            }
            if (event.ownerId === undefined || event.ownerId === this.ownerId) {
                this.durableAssetCache.delete(event.hash);
            }
        });
    }

    /**
     * Drop every in-flight transfer, its partial chunks, and its stall timer.
     *
     * The session owner discards this instance on teardown; without an explicit
     * disposal the armed timers keep firing against a dead session and the
     * retained chunk buffers outlive it.
     */
    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.invalidateUnfinishedTransfers();
        this.localAssets.clear();
        this.stagingLeaseHashById.clear();
        this.durableAssetCache.clear();
        this.unsubscribeInvalidation?.();
        this.unsubscribeInvalidation = null;
    }

    private invalidateUnfinishedTransfers(): void {
        this.transferLifetime++;
        this.resumeAbort.abort();
        this.resumeAbort = new AbortController();
        this.chunkTails.clear();
        this.journalByHash.clear();
        for (const partial of this.retainedTransfers.values()) {
            clearTimeout(partial.timer);
        }
        this.retainedTransfers.clear();
        this.receiveAttempts.clear();
        for (const timer of this.stallTimers.values()) {
            clearTimeout(timer);
        }
        this.stallTimers.clear();
        this.incomingTransfers.clear();
        this.requestedHashes.clear();
        this.retryNotBefore.clear();
        this.failedAttempts.clear();
        this.abandonedHashes.clear();
        this.servingHashesByPeer.clear();
    }

    /** Register a local asset (e.g. after recording or importing). */
    async addLocalAsset(blob: Blob, name: string): Promise<string> {
        const ownerId = this.ownerId;
        const lifetime = this.transferLifetime;
        this.assertLocalAssetAuthority(ownerId, lifetime);
        const hash = await hashBlob(blob);
        this.assertLocalAssetAuthority(ownerId, lifetime);
        await this.retainOriginal(blob, name, hash, ownerId, lifetime, { onlyWithDirectoryPicker: true });
        this.assertLocalAssetAuthority(ownerId, lifetime);
        const existing = this.localAssets.get(hash);
        if (existing) {
            existing.durable = true;
        } else {
            this.localAssets.set(hash, { blob, name, durable: true, stagingLeaseIds: new Set() });
        }
        return hash;
    }

    /** Stage an import in this live Collaboration session until commit or cancellation. */
    async stageLocalAsset(blob: Blob, name: string): Promise<{ hash: string; leaseId: string }> {
        const ownerId = this.ownerId;
        const lifetime = this.transferLifetime;
        this.assertLocalAssetAuthority(ownerId, lifetime);
        const hash = await hashBlob(blob);
        this.assertLocalAssetAuthority(ownerId, lifetime);
        await this.retainOriginal(blob, name, hash, ownerId, lifetime);
        this.assertLocalAssetAuthority(ownerId, lifetime);
        const leaseId = `asset-stage-${crypto.randomUUID()}`;
        const existing = this.localAssets.get(hash);
        if (existing) {
            existing.stagingLeaseIds.add(leaseId);
        } else {
            this.localAssets.set(hash, { blob, name, durable: false, stagingLeaseIds: new Set([leaseId]) });
        }
        this.stagingLeaseHashById.set(leaseId, hash);
        return { hash, leaseId };
    }

    private assertLocalAssetAuthority(ownerId: string, lifetime: number): void {
        if (this.disposed) {
            throw new Error('AssetTransfer is disposed');
        }
        if (this.ownerId !== ownerId || this.transferLifetime !== lifetime) {
            throw new Error('Project original ownership changed');
        }
    }

    /** Make every verified source independently reopenable before exposing it to a clip or peer. */
    private async retainOriginal(
        blob: Blob,
        name: string,
        hash: string,
        expectedOwnerId = this.ownerId,
        expectedLifetime = this.transferLifetime,
        options: { onlyWithDirectoryPicker?: boolean } = {}
    ): Promise<void> {
        // Originals live in the IndexedDB durableAssets store, not a directory handle, so
        // stageLocalAsset and retainLocalOriginal only require IndexedDB (works in Firefox).
        // addLocalAsset and peer receive keep the prior directory-picker gate to preserve
        // their session-local and peer-receive storage behavior.
        if (
            typeof window === 'undefined' ||
            typeof indexedDB === 'undefined' ||
            (options.onlyWithDirectoryPicker && typeof window.showDirectoryPicker !== 'function')
        ) {
            return;
        }
        const isCurrent = () =>
            !this.disposed && this.transferLifetime === expectedLifetime && this.ownerId === expectedOwnerId;
        await this.runOwnerOperation(async (assets) => {
            if (!isCurrent()) {
                throw new Error('Project original ownership changed');
            }
            const alreadyOwned = await assets.reopenDurableAsset(hash);
            if (!isCurrent()) {
                throw new Error('Project original ownership changed');
            }
            if (alreadyOwned.status === 'opened') {
                return;
            }
            if (alreadyOwned.reason !== 'asset-not-owned' && alreadyOwned.reason !== 'missing-asset') {
                throw new Error(`Project original could not be reopened: ${alreadyOwned.reason}`);
            }
            const leaseId = `asset-original-${crypto.randomUUID()}`;
            let staged = false;
            try {
                const result = await assets.stageAsset(leaseId, blob, name);
                staged = true;
                if (!isCurrent()) {
                    throw new Error('Project original staging was superseded');
                }
                if (result.hash !== hash) {
                    throw new Error('Project original changed while it was staged');
                }
                const promoted = await assets.promoteStagedAsset(leaseId, hash);
                if (promoted.status === 'failed') {
                    throw new Error(`Project original could not be retained: ${promoted.reason}`);
                }
                staged = false;
                if (!isCurrent()) {
                    throw new Error('Project original promotion was superseded');
                }
            } catch (error) {
                if (staged) {
                    const released = await assets.releaseStagedAsset(leaseId, hash);
                    if (released.status === 'failed') {
                        throw new Error(`Project original staging could not be released: ${released.reason}`, {
                            cause: error,
                        });
                    }
                }
                throw error;
            }
        });
    }

    /** Release one unresolved live-session staging reference. */
    releaseStagedAsset(leaseId: string): void {
        const hash = this.stagingLeaseHashById.get(leaseId);
        if (!hash) {
            return;
        }
        this.stagingLeaseHashById.delete(leaseId);
        const entry = this.localAssets.get(hash);
        if (!entry) {
            return;
        }
        entry.stagingLeaseIds.delete(leaseId);
        if (!entry.durable && entry.stagingLeaseIds.size === 0) {
            this.localAssets.delete(hash);
        }
    }

    /** Promote one live-session staging reference to committed availability. */
    promoteStagedAsset(leaseId: string): boolean {
        if (this.disposed) {
            return false;
        }
        const hash = this.stagingLeaseHashById.get(leaseId);
        if (!hash) {
            return false;
        }
        this.stagingLeaseHashById.delete(leaseId);
        const entry = this.localAssets.get(hash);
        if (!entry) {
            throw new Error(`Cannot promote missing staged asset lease: ${leaseId}`);
        }
        if (!entry.stagingLeaseIds.delete(leaseId)) {
            throw new Error(`Cannot promote missing staged asset lease: ${leaseId}`);
        }
        entry.durable = true;
        return true;
    }

    /** Stage a caller-keyed restartable original for future #2648 integration. */
    async stageDurableAsset(
        blob: Blob,
        name: string,
        leaseId: string,
        options: DurableAssetStageOptions = {}
    ): Promise<{ hash: string; leaseId: string }> {
        this.protectedStageRecoveryIds.add(getDefaultStageRecoveryId(leaseId));
        return this.runOwnerOperation(async (durableAssets) => {
            if (!this.durableStagingReady) {
                throw new Error('Durable asset staging is unavailable until synchronized owner persistence completes');
            }
            const staged = await durableAssets.stageAsset(leaseId, blob, name);
            const recoveryId = getDefaultStageRecoveryId(staged.leaseId);
            if (options.protectAcrossTransfer) {
                // Register while this owner's durable operation is still held.
                // A replacement transfer's startup recovery is serialized
                // behind this point and therefore cannot release the stage in
                // the gap between durable commit and the caller receiving it.
                protectLiveStageRecovery(this.ownerId, recoveryId);
            }
            if (!this.disposed) {
                this.protectedStageRecoveryIds.add(recoveryId);
                this.durableAssetCache.set(staged.hash, { blob: staged.blob, name: staged.name });
            }
            return { hash: staged.hash, leaseId: staged.leaseId };
        });
    }

    /** Keep one caller-owned staged lease live while its transport object is replaced. */
    protectDurableStagedAssetAcrossTransfer(leaseId: string): void {
        if (this.disposed) {
            throw new Error('AssetTransfer is disposed');
        }
        const recoveryId = getDefaultStageRecoveryId(leaseId);
        this.protectedStageRecoveryIds.add(recoveryId);
        protectLiveStageRecovery(this.ownerId, recoveryId);
    }

    /** Verify and reopen one exact staged original after owner recreation. */
    async reopenDurableStagedAsset(leaseId: string, expectedHash: string): Promise<ReopenStagedAssetResult> {
        // Possession of the exact lease/hash pair is the live caller renewing
        // ownership of a pending stage after recreation. Protect its default
        // release claim before startup recovery can treat it as abandoned.
        const defaultRecoveryId = getDefaultStageRecoveryId(leaseId);
        this.protectedStageRecoveryIds.add(defaultRecoveryId);
        return this.runOwnerOperation(async (durableAssets) => {
            const result = await durableAssets.reopenStagedAsset(leaseId, expectedHash);
            if (result.status === 'failed') {
                if (result.reason !== 'lease-hash-mismatch' && result.reason !== 'lease-owner-mismatch') {
                    this.protectedStageRecoveryIds.delete(defaultRecoveryId);
                    releaseLiveStageRecovery(defaultRecoveryId);
                }
            }
            if (result.status === 'opened' && !this.disposed) {
                this.durableAssetCache.set(result.hash, { blob: result.blob, name: result.name });
            }
            return result;
        });
    }

    /** Verify and reopen one project-owned original after owner recreation. */
    async reopenDurableAsset(hash: string): Promise<ReopenDurableAssetResult> {
        return this.runOwnerOperation(async (durableAssets) => {
            const result = await durableAssets.reopenDurableAsset(hash);
            if (result.status === 'opened' && !this.disposed) {
                this.durableAssetCache.set(result.hash, { blob: result.blob, name: result.name });
            }
            return result;
        });
    }

    /** Release one hash-bound staging reference exactly once. */
    async releaseDurableStagedAsset(leaseId: string, expectedHash: string): Promise<ReleaseStagedAssetResult> {
        const defaultRecoveryId = getDefaultStageRecoveryId(leaseId);
        this.protectedStageRecoveryIds.add(defaultRecoveryId);
        const result = await this.runOwnerOperation(async (durableAssets) => {
            const result = await durableAssets.releaseStagedAsset(leaseId, expectedHash);
            if (!this.disposed && result.status === 'released' && !result.ownerRetained) {
                this.durableAssetCache.delete(result.hash);
            }
            return result;
        });
        if (result.status !== 'failed') {
            this.protectedStageRecoveryIds.delete(defaultRecoveryId);
            releaseLiveStageRecovery(defaultRecoveryId);
        }
        return result;
    }

    /** Atomically release a complete prepared resource set or leave every lease staged. */
    async releaseDurableStagedAssets(bindings: readonly StagedAssetBinding[]): Promise<ReleaseStagedAssetsResult> {
        const defaultRecoveryIds = bindings.map((binding) => getDefaultStageRecoveryId(binding.leaseId));
        for (const recoveryId of defaultRecoveryIds) {
            this.protectedStageRecoveryIds.add(recoveryId);
        }
        const result = await this.runOwnerOperation(async (durableAssets) => {
            const result = await durableAssets.releaseStagedAssets(bindings);
            if (!this.disposed && result.status === 'released') {
                for (const release of result.releases) {
                    if (release.status === 'released' && !release.ownerRetained) {
                        this.durableAssetCache.delete(release.hash);
                    }
                }
            }
            return result;
        });
        if (result.status !== 'failed') {
            for (const recoveryId of defaultRecoveryIds) {
                this.protectedStageRecoveryIds.delete(recoveryId);
                releaseLiveStageRecovery(recoveryId);
            }
        }
        return result;
    }

    /** Promote one hash-bound staging reference exactly once. */
    async promoteDurableStagedAsset(leaseId: string, expectedHash: string): Promise<PromoteStagedAssetResult> {
        const defaultRecoveryId = getDefaultStageRecoveryId(leaseId);
        this.protectedStageRecoveryIds.add(defaultRecoveryId);
        const result = await this.runOwnerOperation(async (durableAssets) => {
            const result = await durableAssets.promoteStagedAsset(leaseId, expectedHash);
            if (!this.disposed && result.status !== 'failed') {
                this.durableAssetCache.set(result.hash, { blob: result.blob, name: result.name });
            }
            return result;
        });
        if (result.status !== 'failed') {
            this.protectedStageRecoveryIds.delete(defaultRecoveryId);
            releaseLiveStageRecovery(defaultRecoveryId);
        }
        return result;
    }

    /** Persist exact committed-asset promotion ownership before the project transaction starts. */
    async prepareDurablePromotionRecovery(
        recoveryId: string,
        bindings: readonly StagedAssetBinding[],
        commitProof?: DurableAssetCommitProof
    ) {
        const result = await this.runBindingOwnerOperation(bindings, (durableAssets) =>
            durableAssets.preparePromotionRecovery(recoveryId, bindings, commitProof)
        );
        if (result.status !== 'failed') {
            for (const binding of bindings) {
                const recoveryId = getDefaultStageRecoveryId(binding.leaseId);
                this.protectedStageRecoveryIds.delete(recoveryId);
                releaseLiveStageRecovery(recoveryId);
            }
        }
        return result;
    }

    /** Make a prepared promotion restart-executable after the command returns durable commit proof. */
    async commitDurablePromotionRecovery(recoveryId: string) {
        return this.runRecoveryOwnerOperation(recoveryId, (durableAssets) =>
            durableAssets.commitPromotionRecovery(recoveryId)
        );
    }

    /** Prove every committed lease promoted before retiring its durable recovery journal. */
    async completeDurablePromotionRecovery(recoveryId: string) {
        return this.runRecoveryOwnerOperation(recoveryId, (durableAssets) =>
            durableAssets.completePromotionRecovery(recoveryId)
        );
    }

    /** Retire a pre-commit recovery claim before releasing its staged leases. */
    async cancelDurablePromotionRecovery(recoveryId: string) {
        return this.runRecoveryOwnerOperation(recoveryId, (durableAssets) =>
            durableAssets.cancelPromotionRecovery(recoveryId)
        );
    }

    /** Persist exact staged-asset cleanup ownership before a terminal caller may disappear. */
    async prepareDurableCleanupRecovery(recoveryId: string, bindings: readonly StagedAssetBinding[]) {
        const result = await this.runBindingOwnerOperation(bindings, (durableAssets) =>
            durableAssets.prepareCleanupRecovery(recoveryId, bindings)
        );
        if (result.status !== 'failed') {
            for (const binding of bindings) {
                const recoveryId = getDefaultStageRecoveryId(binding.leaseId);
                this.protectedStageRecoveryIds.delete(recoveryId);
                releaseLiveStageRecovery(recoveryId);
            }
        }
        return result;
    }

    /** Atomically replace a pre-commit promotion claim with exact restart-safe cleanup ownership. */
    async transitionDurablePromotionRecoveryToCleanup(recoveryId: string, bindings: readonly StagedAssetBinding[]) {
        return this.runBindingOwnerOperation(bindings, (durableAssets) =>
            durableAssets.transitionPromotionRecoveryToCleanup(recoveryId, bindings)
        );
    }

    /** Release every cleanup-owned lease and retire its journal atomically. */
    async completeDurableCleanupRecovery(recoveryId: string) {
        return this.runRecoveryOwnerOperation(recoveryId, (durableAssets) =>
            durableAssets.completeCleanupRecovery(recoveryId)
        );
    }

    /** Release this project identity's durable reference without affecting another project. */
    async releaseDurableAsset(hash: string): Promise<ReleaseOwnedAssetResult> {
        return this.runOwnerOperation((durableAssets) => durableAssets.releaseOwnedAsset(hash));
    }

    /** Journal the exact provisional-to-project handoff before CRDT persistence begins. */
    async prepareDurableOwnerRebind(nextOwnerId: string) {
        return this.runOwnerOperation(async (durableAssets) => {
            const sources: Array<{
                repository: DurableAssetRepository;
                created: boolean;
                abortSettled: boolean;
                progress: DurableOwnerHandoffSourceProgress;
            }> = [];
            const prepare = async (repository: DurableAssetRepository) => {
                const prepared = await repository.prepareOwnerRebind(nextOwnerId);
                if (prepared.status !== 'failed') {
                    sources.push({
                        repository,
                        created: prepared.created,
                        abortSettled: false,
                        progress: {
                            previousOwnerId: prepared.previousOwnerId,
                            status: prepared.previousOwnerId === nextOwnerId ? 'committed' : 'pending',
                            reboundHashes: [],
                        },
                    });
                }
                return prepared;
            };
            const copyProgress = (): DurableOwnerHandoffProgress => ({
                targetOwnerId: nextOwnerId,
                sources: sources.map(({ progress }) => ({ ...progress, reboundHashes: [...progress.reboundHashes] })),
            });
            const rollbackCreated = async (): Promise<DurableOwnerHandoffSettlement> => {
                const failures: unknown[] = [];
                for (const source of sources.toReversed()) {
                    if (!source.created || source.abortSettled || source.progress.status === 'committed') {
                        continue;
                    }
                    try {
                        const aborted = await source.repository.abortOwnerRebind(nextOwnerId);
                        if (aborted.status === 'failed') {
                            failures.push(new Error(`Durable asset owner handoff abort failed: ${aborted.reason}`));
                        } else {
                            source.abortSettled = true;
                        }
                    } catch (error) {
                        failures.push(error);
                    }
                }
                if (failures.length > 0) {
                    return {
                        status: 'retry-required',
                        phase: 'abort',
                        error:
                            failures.length === 1
                                ? failures[0]
                                : new AggregateError(failures, 'Durable asset owner handoff rollback failed'),
                        progress: copyProgress(),
                    };
                }
                return { status: 'aborted', phase: 'abort', progress: copyProgress() };
            };

            let preparationError: unknown = null;
            let preparationFailureReason: DurableAssetFailure['reason'] | null = null;
            try {
                const current = await prepare(durableAssets);
                if (current.status === 'failed') {
                    return current;
                }
                for (const source of this.durableOwnerHandoffSources.values()) {
                    const incoming = await source.resumeOwnerRebinds(undefined, rebindLiveStageRecoveries);
                    if (incoming.status === 'failed') {
                        preparationFailureReason = 'owner-handoff-conflict';
                        preparationError = new Error(`Durable asset owner handoff recovery failed: ${incoming.reason}`);
                        break;
                    }
                    const prepared = await prepare(source);
                    if (prepared.status === 'failed') {
                        preparationFailureReason = prepared.reason;
                        preparationError = new Error(
                            `Durable asset owner handoff preparation failed: ${prepared.reason}`
                        );
                        break;
                    }
                }
            } catch (error) {
                preparationError = error;
            }

            let phase: 'pending' | 'committing' | 'committed' | 'aborting' | 'aborted' = 'pending';
            const handoff: PreparedDurableOwnerHandoff = {
                status: 'prepared',
                phase: 'pending',
                previousOwnerId: this.ownerId,
                ownerId: nextOwnerId,
                progress: copyProgress(),
                commit: () =>
                    runDurableOwnerOperation(async () => {
                        if (phase === 'aborted' || phase === 'aborting') {
                            return {
                                status: 'retry-required',
                                phase: 'abort',
                                error: new Error('Durable asset owner handoff was already aborted'),
                                progress: copyProgress(),
                            };
                        }
                        if (phase === 'committed') {
                            return { status: 'committed', phase: 'commit', progress: copyProgress() };
                        }
                        phase = 'committing';
                        for (const source of sources) {
                            if (source.progress.status === 'committed') {
                                continue;
                            }
                            let committed: RebindDurableAssetOwnerResult;
                            try {
                                committed = await source.repository.commitOwnerRebind(nextOwnerId);
                            } catch (error) {
                                return { status: 'retry-required', phase: 'commit', error, progress: copyProgress() };
                            }
                            if (committed.status === 'failed') {
                                return {
                                    status: 'retry-required',
                                    phase: 'commit',
                                    error: new Error(`Durable asset owner rebind failed: ${committed.reason}`),
                                    progress: copyProgress(),
                                };
                            }
                            source.progress.status = 'committed';
                            source.progress.reboundHashes = [...committed.reboundHashes];
                            rebindLiveStageRecoveries(committed.previousOwnerId, nextOwnerId);
                        }
                        phase = 'committed';
                        if (!this.disposed) {
                            this.installReboundDurableOwner(nextOwnerId);
                        }
                        return { status: 'committed', phase: 'commit', progress: copyProgress() };
                    }),
                abort: async () => {
                    if (phase === 'committing' || phase === 'committed') {
                        return {
                            status: 'retry-required',
                            phase: 'commit',
                            error: new Error('Durable asset owner handoff commit already started'),
                            progress: copyProgress(),
                        };
                    }
                    if (phase === 'aborted') {
                        return { status: 'aborted', phase: 'abort', progress: copyProgress() };
                    }
                    phase = 'aborting';
                    const result = await runDurableOwnerOperation(rollbackCreated);
                    phase = result.status === 'aborted' ? 'aborted' : 'aborting';
                    return result;
                },
            };

            if (preparationError === null) {
                return handoff;
            }
            // Preparation already runs under this transfer's durable-owner
            // serialization. Re-entering the global owner operation here
            // would wait on itself and strand rollback forever.
            const rollback = await rollbackCreated();
            if (rollback.status === 'aborted') {
                if (preparationFailureReason) {
                    return { status: 'failed' as const, reason: preparationFailureReason };
                }
                if (preparationError instanceof Error) {
                    throw preparationError;
                }
                throw new Error(describeError(preparationError));
            }
            return {
                ...handoff,
                status: 'retry-required' as const,
                phase: 'abort' as const,
                error: preparationError,
                progress: rollback.progress,
            };
        });
    }

    /** Commit a journaled handoff after CRDT persistence has adopted the project owner. */
    async commitDurableOwnerRebind(nextOwnerId: string): Promise<RebindDurableAssetOwnerResult> {
        return this.commitDurableOwnerRebindTransaction(nextOwnerId, false);
    }

    private commitDurableOwnerRebindTransaction(
        nextOwnerId: string,
        allowDisposed: boolean
    ): Promise<RebindDurableAssetOwnerResult> {
        return this.runOwnerOperation(
            async (durableAssets) => {
                const previousOwnerId = this.ownerId;
                const reboundHashes = new Set<string>();
                for (const source of [durableAssets, ...this.durableOwnerHandoffSources.values()]) {
                    const result = await source.commitOwnerRebind(nextOwnerId);
                    if (result.status === 'failed') {
                        return result;
                    }
                    rebindLiveStageRecoveries(result.previousOwnerId, nextOwnerId);
                    for (const hash of result.reboundHashes) {
                        reboundHashes.add(hash);
                    }
                }
                if (this.disposed) {
                    return {
                        status: 'rebound',
                        previousOwnerId,
                        ownerId: nextOwnerId,
                        reboundHashes: [...reboundHashes],
                    };
                }
                this.installReboundDurableOwner(nextOwnerId);
                return {
                    status: 'rebound',
                    previousOwnerId,
                    ownerId: nextOwnerId,
                    reboundHashes: [...reboundHashes],
                };
            },
            { allowDisposed }
        );
    }

    private installReboundDurableOwner(nextOwnerId: string): void {
        this.invalidateUnfinishedTransfers();
        this.unsubscribeInvalidation?.();
        this.ownerId = nextOwnerId;
        this.resumeRepository = createAssetTransferResumeRepository(nextOwnerId);
        this.durableAssets = createDurableAssetRepository(nextOwnerId);
        this.durableOwnerHandoffSources.clear();
        this.ownerRecoveryPending = true;
        this.durableStagingReady = true;
        this.unsubscribeInvalidation = this.durableAssets.subscribeInvalidation((event) => {
            if (this.disposed) {
                return;
            }
            if (event.ownerId === undefined || event.ownerId === this.ownerId) {
                this.durableAssetCache.delete(event.hash);
            }
        });
    }

    /** Resume target-keyed owner handoffs only while the exact persisted project load stays authoritative. */
    async resumeDurableOwnerRebindsAfterProjectLoad(authority: DurableOwnerRecoveryAuthority): Promise<void> {
        try {
            await this.runOwnerOperation(() => Promise.resolve(undefined), {
                resumeOwnerRebinds: true,
                resumeRecoveries: true,
                recoveryAuthority: authority,
            });
            if (
                !this.disposed &&
                authority.isCurrent() &&
                !authority.signal.aborted &&
                authority.ownerId === this.ownerId
            ) {
                await this.resumeRepository.expire();
            }
        } catch (error) {
            if (!(error instanceof DurableOwnerRecoveryCancelled)) {
                throw error;
            }
        }
    }

    private runOwnerOperation<Result>(
        operation: (durableAssets: DurableAssetRepository) => Promise<Result>,
        options: {
            allowDisposed?: boolean;
            resumeOwnerRebinds?: boolean;
            resumeRecoveries?: boolean;
            recoveryAuthority?: DurableOwnerRecoveryAuthority;
        } = {}
    ): Promise<Result> {
        const transferPredecessor = this.ownerOperationTail;
        const task = runDurableOwnerOperation(async () => {
            await transferPredecessor;
            if (this.disposed && !options.allowDisposed) {
                throw new Error('AssetTransfer is disposed');
            }
            return (async () => {
                const recoveryIsAuthorized = () =>
                    !options.recoveryAuthority ||
                    (!options.recoveryAuthority.signal.aborted &&
                        options.recoveryAuthority.ownerId === this.ownerId &&
                        options.recoveryAuthority.isCurrent());
                const recoveryFence: DurableAssetRecoveryFence | undefined = options.recoveryAuthority
                    ? { isCurrent: recoveryIsAuthorized, signal: options.recoveryAuthority.signal }
                    : undefined;
                if (options.resumeOwnerRebinds && this.ownerRecoveryPending && recoveryIsAuthorized()) {
                    const recovery = await this.durableAssets.resumeOwnerRebinds(
                        recoveryFence,
                        rebindLiveStageRecoveries
                    );
                    if (recovery.status === 'failed') {
                        throw new Error(`Durable asset owner recovery failed: ${recovery.reason}`);
                    }
                    if (recovery.status === 'cancelled' || !recoveryIsAuthorized()) {
                        throw new DurableOwnerRecoveryCancelled();
                    }
                    this.ownerRecoveryPending = false;
                }
                if (options.resumeRecoveries && recoveryIsAuthorized()) {
                    const protectedRecoveryIds = new Set([
                        ...this.protectedStageRecoveryIds,
                        ...getLiveStageRecoveries(this.ownerId),
                    ]);
                    const recovery = await this.durableAssets.resumeRecoveries(
                        protectedRecoveryIds,
                        durableAssetCommitProof.getDisposition,
                        false,
                        recoveryFence
                    );
                    if (recovery.status === 'failed') {
                        throw new Error(`Durable asset promotion recovery failed: ${recovery.reason}`);
                    }
                    if (recovery.status === 'cancelled' || !recoveryIsAuthorized()) {
                        throw new DurableOwnerRecoveryCancelled();
                    }
                }
                return operation(this.durableAssets);
            })();
        });
        this.ownerOperationTail = task.then(
            () => undefined,
            () => undefined
        );
        return task;
    }

    private runBindingOwnerOperation<Result>(
        bindings: readonly StagedAssetBinding[],
        operation: (durableAssets: DurableAssetRepository) => Promise<Result>
    ) {
        return this.runOwnerOperation(
            async (current) => {
                const resolved = await durableAssetOwnerResolution.binding(bindings);
                if (resolved.status === 'failed') {
                    return resolved;
                }
                return operation(
                    resolved.ownerId === this.ownerId ? current : createDurableAssetRepository(resolved.ownerId)
                );
            },
            { resumeRecoveries: false }
        );
    }

    private runRecoveryOwnerOperation<Result>(
        recoveryId: string,
        operation: (durableAssets: DurableAssetRepository) => Promise<Result>
    ) {
        return this.runOwnerOperation(
            async (current) => {
                const resolved = await durableAssetOwnerResolution.recovery(recoveryId);
                if (resolved.status === 'failed') {
                    return resolved;
                }
                return operation(
                    resolved.status === 'missing' || resolved.ownerId === this.ownerId
                        ? current
                        : createDurableAssetRepository(resolved.ownerId)
                );
            },
            { resumeRecoveries: false }
        );
    }

    /** Check if an asset is available locally. */
    hasAsset(hash: string): boolean {
        return this.localAssets.has(hash) || this.durableAssetCache.has(hash);
    }

    /** Get a local asset by hash. */
    getAsset(hash: string): Blob | undefined {
        return this.localAssets.get(hash)?.blob ?? this.durableAssetCache.get(hash)?.blob;
    }

    /** Carry a verified resident original forward when opening an older project. */
    async retainLocalOriginal(hash: string): Promise<boolean> {
        if (typeof window === 'undefined' || typeof indexedDB === 'undefined') {
            return false;
        }
        const blob = this.getAsset(hash);
        if (!blob) {
            return false;
        }
        const ownerId = this.ownerId;
        const lifetime = this.transferLifetime;
        if ((await hashBlob(blob)) !== hash) {
            throw new Error(`Resident project original has changed: ${hash}`);
        }
        if (this.disposed || this.ownerId !== ownerId || this.transferLifetime !== lifetime) {
            throw new Error('Project original ownership changed');
        }
        await this.retainOriginal(blob, hash, hash, ownerId, lifetime);
        this.assertLocalAssetAuthority(ownerId, lifetime);
        return true;
    }

    /**
     * Request a missing asset from connected peers.
     *
     * Idempotent while the request is alive: repeated calls for a hash that is
     * already held, already in flight, or still outstanding are dropped, so a
     * per-tick caller cannot flood the channel. Once a transfer aborts, the
     * hash becomes requestable again — that is what makes an interrupted asset
     * recoverable inside the same session — but only after
     * {@link ASSET_REQUEST_RETRY_COOLDOWN_MS}, and only for
     * {@link ASSET_REQUEST_MAX_ATTEMPTS} attempts in total. The caller is the
     * scheduler tick (~100/s), so this method owns the whole retry policy and
     * must stay a handful of lookups.
     */
    requestAsset(hash: string): void {
        if (this.disposed) {
            return;
        }
        if (
            this.localAssets.has(hash) ||
            this.durableAssetCache.has(hash) ||
            this.incomingTransfers.has(hash) ||
            this.requestedHashes.has(hash)
        ) {
            return;
        }
        if (this.abandonedHashes.has(hash)) {
            return;
        }
        const notBefore = this.retryNotBefore.get(hash);
        if (notBefore !== undefined && Date.now() < notBefore) {
            return;
        }
        if (!this.durableStagingReady) {
            return;
        }

        // Mark the hash as outstanding so an incoming manifest for it is treated
        // as a solicited reply rather than an unsolicited transfer slot.
        this.requestedHashes.add(hash);
        const retained = this.retainedTransfers.get(hash);
        if (retained) {
            clearTimeout(retained.timer);
            this.retainedTransfers.delete(hash);
        }
        const attempt: ReceiveAttempt = {
            token: crypto.randomUUID(),
            lifetime: this.transferLifetime,
            partial: retained?.transfer,
            repairSequence: 0,
            badIndices: new Map(),
        };
        this.receiveAttempts.set(hash, attempt);
        attempt.recovery = this.recoverAndRequest(hash, attempt).catch((error: unknown) => {
            if (this.attemptIsCurrent(hash, attempt)) {
                this.abortTransfer(hash, `asset request failed (${describeError(error)})`, true);
            }
        });
    }

    private attemptIsCurrent(hash: string, attempt: ReceiveAttempt): boolean {
        return (
            !this.disposed && attempt.lifetime === this.transferLifetime && this.receiveAttempts.get(hash) === attempt
        );
    }

    private resumeAuthority(hash: string, attempt: ReceiveAttempt): ResumeAuthority {
        return { signal: this.resumeAbort.signal, isCurrent: () => this.attemptIsCurrent(hash, attempt) };
    }

    private async recoverAndRequest(hash: string, attempt: ReceiveAttempt): Promise<void> {
        try {
            const journal = await this.resumeRepository.claim(hash, attempt.token, this.resumeAuthority(hash, attempt));
            if (journal) {
                this.recordJournal(hash, attempt, journal.metadata);
            }
            if (!this.attemptIsCurrent(hash, attempt)) {
                return;
            }
            if (journal) {
                attempt.partial = undefined;
                const chunks = new Map<number, Uint8Array>();
                const corrupt: number[] = [];
                for await (const entry of journal.chunks) {
                    if (!this.attemptIsCurrent(hash, attempt)) {
                        return;
                    }
                    const chunk = entry.chunk;
                    const expectedSize = Math.min(
                        journal.metadata.manifest.chunkSize,
                        journal.metadata.manifest.size - entry.index * journal.metadata.manifest.chunkSize
                    );
                    if (
                        chunk &&
                        chunk.data.byteLength === expectedSize &&
                        isChunkDigest(chunk.digest) &&
                        (await hashBytes(chunk.data)) === chunk.digest
                    ) {
                        chunks.set(entry.index, chunk.data);
                    } else {
                        corrupt.push(entry.index);
                    }
                    if (!this.attemptIsCurrent(hash, attempt)) {
                        return;
                    }
                }
                if (corrupt.length > 0) {
                    const metadata = await this.resumeRepository.discard(
                        journal.metadata,
                        corrupt,
                        this.resumeAuthority(hash, attempt)
                    );
                    this.recordJournal(hash, attempt, metadata);
                }
                attempt.partial = {
                    manifest: { ...journal.metadata.manifest, integrityVersion: ASSET_CHUNK_INTEGRITY_VERSION },
                    peerId: '',
                    chunks,
                    receivedBitmap: new Set(chunks.keys()),
                    pendingIndices: new Map(),
                };
                attempt.restored = true;
            }
        } catch (error) {
            if (!this.attemptIsCurrent(hash, attempt)) {
                return;
            }
            attempt.persistenceUnavailable = true;
            logger.warn('[AssetTransfer] Resume storage could not be read:', error);
        }
        if (!this.attemptIsCurrent(hash, attempt)) {
            return;
        }
        if (attempt.partial && attempt.partial.receivedBitmap.size === attempt.partial.manifest.chunkCount) {
            attempt.assembling = true;
            this.clearStallTimer(hash);
            await this.assembleAsset(hash, attempt.partial, attempt);
            return;
        }
        attempt.localLookupInProgress = true;
        try {
            if (await this.fulfillFromDurableOriginal(hash, attempt)) {
                return;
            }
            if (await this.fulfillFromMappedLibrary(hash, attempt)) {
                return;
            }
        } finally {
            attempt.localLookupInProgress = false;
        }
        if (!this.attemptIsCurrent(hash, attempt)) {
            return;
        }

        const msg: AssetControlMessage = {
            type: 'asset.request',
            hash,
            missingChunks: attempt.partial
                ? Array.from({ length: attempt.partial.manifest.chunkCount }, (_, index) => index).filter(
                      (index) => !attempt.partial?.receivedBitmap.has(index)
                  )
                : [],
            attemptToken: attempt.token,
            integrityVersion: ASSET_CHUNK_INTEGRITY_VERSION,
        };

        attempt.requestIssued = true;
        this.armStallTimer(hash);
        this.peerManager.broadcastCrdtSync({
            type: 'crdt-sync',
            docId: DOC_ID_ASSET,
            data: JSON.stringify(msg),
        });
    }

    private async fulfillFromDurableOriginal(hash: string, attempt: ReceiveAttempt): Promise<boolean> {
        // Opening an already-owned original reads owned durable bytes and needs no resume-journal
        // write, so unreadable partial-transfer storage must not hide it from this local lookup.
        const opened = await this.reopenDurableAsset(hash);
        if (!this.attemptIsCurrent(hash, attempt)) {
            return false;
        }
        if (opened.status === 'opened') {
            attempt.assembling = true;
            await this.publishVerifiedAsset(hash, opened.blob, opened.name, attempt);
            return true;
        }
        if (opened.reason !== 'asset-not-owned' && opened.reason !== 'missing-asset') {
            throw new Error(`Project original failed integrity verification: ${opened.reason}`);
        }
        return false;
    }

    private async fulfillFromMappedLibrary(hash: string, attempt: ReceiveAttempt): Promise<boolean> {
        if (attempt.persistenceUnavailable) {
            return false;
        }
        const isCurrent = () => this.attemptIsCurrent(hash, attempt);
        let blob: Blob;
        let name: string;
        try {
            const file = await resolveMappedLibraryAssetCandidate({ hash, isCurrent });
            if (
                !isCurrent() ||
                !file ||
                !Number.isSafeInteger(file.size) ||
                file.size === 0 ||
                file.size > MAX_ASSET_SIZE ||
                file.name.length === 0 ||
                file.name.length > MAX_ASSET_NAME_LEN ||
                file.type.length > MAX_ASSET_MIME_LEN
            ) {
                return false;
            }
            const buffer = await file.arrayBuffer();
            if (!isCurrent() || buffer.byteLength !== file.size) {
                return false;
            }
            const copied = new Uint8Array(buffer.byteLength);
            copied.set(new Uint8Array(buffer));
            if ((await hashBytes(copied)) !== hash || !isCurrent()) {
                return false;
            }
            blob = new Blob([copied], { type: file.type });
            name = file.name;
        } catch {
            return false;
        }
        if (!isCurrent()) {
            return false;
        }
        attempt.assembling = true;
        await this.publishVerifiedAsset(hash, blob, name, attempt);
        return true;
    }

    private async publishVerifiedAsset(hash: string, blob: Blob, name: string, attempt: ReceiveAttempt): Promise<void> {
        if (!this.attemptIsCurrent(hash, attempt)) {
            return;
        }
        await this.retainOriginal(blob, name, hash, this.ownerId, this.transferLifetime, {
            onlyWithDirectoryPicker: true,
        });
        if (!this.attemptIsCurrent(hash, attempt)) {
            return;
        }
        if (attempt.journal) {
            const removed = await this.resumeRepository.remove(attempt.journal, this.resumeAuthority(hash, attempt));
            if (!this.attemptIsCurrent(hash, attempt)) {
                return;
            }
            if (!removed) {
                throw new Error('Asset resume completion was superseded');
            }
            if (this.journalByHash.get(hash) === attempt.journal) {
                this.journalByHash.delete(hash);
            }
        }

        // Both verified sources publish owned resident bytes; durable original
        // ownership still requires explicit hash-bound stage/promotion.
        this.localAssets.set(hash, { blob, name, durable: true, stagingLeaseIds: new Set() });
        this.incomingTransfers.delete(hash);
        this.clearStallTimer(hash);
        this.requestedHashes.delete(hash);
        this.receiveAttempts.delete(hash);
        this.retryNotBefore.delete(hash);
        this.failedAttempts.delete(hash);
        this.callbacks.onAssetAvailable(hash);
    }

    private recordJournal(hash: string, attempt: ReceiveAttempt, metadata: ResumeMetadata): void {
        attempt.journal = metadata;
        const known = this.journalByHash.get(hash);
        if (
            this.attemptIsCurrent(hash, attempt) ||
            (known?.writerId === metadata.writerId && known.generation === metadata.generation)
        ) {
            this.journalByHash.set(hash, metadata);
        }
    }

    /** Handle an incoming asset-related message. */
    async handleMessage(peerId: PeerId, message: PeerMessage): Promise<void> {
        if (this.disposed) {
            return;
        }
        if (message.type !== 'crdt-sync' || message.docId !== DOC_ID_ASSET) {
            return;
        }

        try {
            const data: unknown = JSON.parse(message.data);
            if (!isRecord(data)) {
                return;
            }
            if ('attemptToken' in data && !isAttemptToken(data.attemptToken)) {
                return;
            }
            const token = isAttemptToken(data.attemptToken) ? data.attemptToken : undefined;
            const integrityVersion =
                data.integrityVersion === ASSET_CHUNK_INTEGRITY_VERSION ? ASSET_CHUNK_INTEGRITY_VERSION : undefined;
            const repairSequence = data.repairSequence === undefined ? undefined : data.repairSequence;
            if (
                repairSequence !== undefined &&
                (!Number.isInteger(repairSequence) ||
                    typeof repairSequence !== 'number' ||
                    repairSequence < 1 ||
                    repairSequence > ASSET_REQUEST_MAX_ATTEMPTS)
            ) {
                return;
            }
            if (data.type === 'asset.request' && typeof data.hash === 'string') {
                await this.handleAssetRequest(
                    peerId,
                    data.hash,
                    data.missingChunks,
                    token,
                    integrityVersion,
                    repairSequence
                );
            } else if (data.type === 'asset.manifest' && isManifestSane(data.manifest)) {
                this.handleManifest(peerId, data.manifest, token);
            } else if (data.type === 'asset.chunk' && typeof data.hash === 'string' && typeof data.index === 'number') {
                const hash = data.hash;
                const index = data.index;
                const encoded = data.data;
                const transfer = this.incomingTransfers.get(hash);
                const attempt = this.receiveAttempts.get(hash);
                if (
                    !transfer ||
                    transfer.peerId !== peerId ||
                    transfer.attemptToken !== token ||
                    !attempt ||
                    (attempt.badIndices.has(index) && attempt.badIndices.get(index) !== repairSequence) ||
                    !this.admitChunk(hash, index, encoded, transfer)
                ) {
                    return;
                }
                const digest = isChunkDigest(data.digest) ? data.digest : undefined;
                await this.queueAcceptedChunk(peerId, hash, index, encoded, token, digest, repairSequence, transfer);
                return;
            }
        } catch (error) {
            logger.warn('[AssetTransfer] Failed to handle message:', error);
        }
    }

    /** Bound queued payloads before an awaited digest or transaction can retain them. */
    private admitChunk(hash: string, index: number, data: unknown, transfer: IncomingTransfer): data is string {
        if (!Number.isInteger(index) || index < 0 || index >= transfer.manifest.chunkCount) {
            this.abortTransfer(hash, `chunk ${index} is outside the declared range`);
            return false;
        }
        if (typeof data !== 'string') {
            this.abortTransfer(hash, `chunk ${index} payload is not a string`);
            return false;
        }
        if (data.length > base64LengthFor(transfer.manifest.chunkSize)) {
            this.abortTransfer(
                hash,
                `chunk ${index} encodes more than the declared chunk size ${transfer.manifest.chunkSize}`
            );
            return false;
        }
        return !transfer.receivedBitmap.has(index) && !transfer.pendingIndices.has(index);
    }

    private async queueAcceptedChunk(
        peerId: PeerId,
        hash: string,
        index: number,
        encoded: string,
        token: string | undefined,
        digest: string | undefined,
        repairSequence: number | undefined,
        transfer: IncomingTransfer
    ): Promise<void> {
        const reservation = Symbol();
        transfer.pendingIndices.set(index, reservation);
        const prior = this.chunkTails.get(hash) ?? Promise.resolve();
        const next = prior.then(() => this.handleChunk(peerId, hash, index, encoded, token, digest, repairSequence));
        this.chunkTails.set(hash, next);
        try {
            await next;
        } catch (error) {
            if (this.incomingTransfers.get(hash) === transfer) {
                this.abortTransfer(hash, `chunk verification failed (${describeError(error)})`, true);
            }
        } finally {
            if (transfer.pendingIndices.get(index) === reservation) {
                transfer.pendingIndices.delete(index);
            }
            if (this.chunkTails.get(hash) === next) {
                this.chunkTails.delete(hash);
            }
        }
    }

    /** Arm (or re-arm) the no-progress deadline for one outstanding hash. */
    private armStallTimer(hash: string): void {
        if (this.disposed) {
            return;
        }
        this.clearStallTimer(hash);
        this.stallTimers.set(
            hash,
            setTimeout(() => {
                this.stallTimers.delete(hash);
                this.abortTransfer(hash, 'the sending peer stopped responding', true);
            }, ASSET_TRANSFER_STALL_TIMEOUT_MS)
        );
    }

    private clearStallTimer(hash: string): void {
        const timer = this.stallTimers.get(hash);
        if (timer !== undefined) {
            clearTimeout(timer);
            this.stallTimers.delete(hash);
        }
    }

    /**
     * End a solicited transfer that cannot complete: release its partial chunks
     * and its outstanding marker, then report the failure.
     *
     * Releasing the marker is the recovery seam — the hash becomes requestable
     * again, so one hostile or dead first-responder no longer makes the asset
     * permanently unfetchable for the rest of the session. Reporting is the
     * user-facing seam: an abandoned transfer used to be a `logger.warn` and
     * nothing else, leaving clips silently unplayable.
     *
     * Failure recovery is rate-limited: a failure arms a cooldown and spends
     * one of the hash's attempts. Its caller is the per-tick scheduler, so an
     * uncooled re-open turns every immediately-aborting failure class into a
     * request/abort loop at peer-RTT speed.
     */
    private abortTransfer(
        hash: string,
        reason: string,
        retainPartial = false,
        outcome: 'failure' | 'cancelled' = 'failure'
    ): void {
        if (this.disposed) {
            return;
        }
        this.clearStallTimer(hash);
        const attempt = this.receiveAttempts.get(hash);
        const partial = this.incomingTransfers.get(hash) ?? attempt?.partial;
        const pendingChunks = this.chunkTails.get(hash);
        this.receiveAttempts.delete(hash);
        const wasOutstanding = this.requestedHashes.delete(hash);
        const wasInFlight = this.incomingTransfers.delete(hash);
        this.chunkTails.delete(hash);
        if (!wasOutstanding && !wasInFlight) {
            return;
        }

        if (outcome === 'failure') {
            const attempts = (this.failedAttempts.get(hash) ?? 0) + 1;
            this.failedAttempts.set(hash, attempts);
            if (attempts >= ASSET_REQUEST_MAX_ATTEMPTS) {
                this.abandonedHashes.add(hash);
                this.retryNotBefore.delete(hash);
            } else {
                this.retryNotBefore.set(hash, Date.now() + ASSET_REQUEST_RETRY_COOLDOWN_MS);
            }
        }

        if (retainPartial && !this.abandonedHashes.has(hash) && partial?.attemptToken && partial.chunks.size > 0) {
            const timer = setTimeout(() => {
                this.retainedTransfers.delete(hash);
            }, ASSET_REQUEST_RETRY_COOLDOWN_MS + ASSET_TRANSFER_STALL_TIMEOUT_MS);
            this.retainedTransfers.set(hash, { transfer: partial, timer });
        }
        if (attempt) {
            const repository = this.resumeRepository;
            const cleanup = (async () => {
                // Local file I/O starts only after the journal is known, and
                // cannot write progress after cancellation invalidates this attempt.
                if (!attempt.localLookupInProgress) {
                    await attempt.recovery;
                }
                await partial?.journalReady?.catch(() => undefined);
                await pendingChunks?.catch(() => undefined);
                const journal = attempt.journal;
                if (!retainPartial && journal) {
                    await repository.remove(journal);
                    const known = this.journalByHash.get(hash);
                    if (known?.writerId === journal.writerId && known.generation === journal.generation) {
                        this.journalByHash.delete(hash);
                    }
                }
                return journal;
            })();
            this.cleanupByHash.set(hash, cleanup);
            const settle = () => {
                if (this.cleanupByHash.get(hash) === cleanup) {
                    this.cleanupByHash.delete(hash);
                }
            };
            void cleanup.then(settle, settle);
            void cleanup.catch((error: unknown) => {
                // Cleanup may finish after a successor request or owner takes over.
                // Its diagnostic must not replace the transfer's authoritative outcome.
                logger.warn('[AssetTransfer] Resume cleanup remains pending:', error);
            });
        }
        if (outcome === 'failure') {
            logger.warn(`[AssetTransfer] Transfer for ${hash} aborted: ${reason}`);
            this.callbacks.onTransferFailed(hash, reason, this.abandonedHashes.has(hash) ? 'abandoned' : 'cooldown');
        }
    }

    /** Explicit cancellation deletes its exact generation without changing peer failures or reporting one. */
    async cancelAssetRequest(hash: string): Promise<void> {
        if (this.disposed) {
            return;
        }
        const knownJournal = this.journalByHash.get(hash);
        const pending = this.cleanupByHash.get(hash);
        const repository = this.resumeRepository;
        const active = this.receiveAttempts.has(hash);
        this.abortTransfer(hash, 'the asset request was cancelled', false, 'cancelled');
        if (active) {
            await this.cleanupByHash.get(hash);
            return;
        }
        const retained = this.retainedTransfers.get(hash);
        if (retained) {
            clearTimeout(retained.timer);
            this.retainedTransfers.delete(hash);
        }
        const journal = (await pending) ?? knownJournal;
        if (journal) {
            await repository.remove(journal);
            if (this.journalByHash.get(hash) === journal) {
                this.journalByHash.delete(hash);
            }
        }
    }

    private async handleAssetRequest(
        peerId: PeerId,
        hash: string,
        missingChunks: unknown,
        attemptToken?: string,
        integrityVersion?: 1,
        repairSequence?: number
    ): Promise<void> {
        const serving = this.servingHashesByPeer.get(peerId) ?? new Map<string, ResponseSlot>();
        const existing = serving.get(hash);
        if (
            existing &&
            attemptToken === existing.current.attemptToken &&
            (repairSequence ?? 0) <
                Math.max(existing.current.repairSequence ?? 0, existing.successor?.repairSequence ?? 0)
        ) {
            return;
        }
        if (
            existing &&
            ((attemptToken === existing.current.attemptToken && repairSequence === existing.current.repairSequence) ||
                (existing.successor &&
                    attemptToken === existing.successor.attemptToken &&
                    repairSequence === existing.successor.repairSequence))
        ) {
            return;
        }
        if (!existing && serving.size >= MAX_CONCURRENT_ASSET_RESPONSES_PER_PEER) {
            return;
        }
        // Normalize before retaining a successor; remote arrays never live in a slot.
        const request: ResponseRequest = {
            attemptToken,
            integrityVersion,
            repairSequence,
            missingChunks: isNonEmptyIndexList(missingChunks)
                ? boundedChunkIndices(missingChunks, Math.ceil(MAX_ASSET_SIZE / ASSET_CHUNK_SIZE))
                : undefined,
        };
        if (existing) {
            existing.successor = request;
            return;
        }
        const slot: ResponseSlot = { current: request };
        const lifetime = this.transferLifetime;
        const isLive = () => !this.disposed && lifetime === this.transferLifetime && serving.get(hash) === slot;
        serving.set(hash, slot);
        this.servingHashesByPeer.set(peerId, serving);
        try {
            let entry: DurableAssetCacheEntry | undefined = this.localAssets.get(hash);
            if (!entry) {
                const durable = await this.runOwnerOperation((assets) => assets.reopenDurableAsset(hash));
                if (!isLive()) {
                    return;
                }
                if (durable.status === 'failed') {
                    this.durableAssetCache.delete(hash);
                    return;
                }
                entry = { blob: durable.blob, name: durable.name };
                this.durableAssetCache.set(hash, entry);
            }
            while (isLive()) {
                const current = slot.current;
                function isCurrent() {
                    const queuedRepair =
                        slot.successor?.attemptToken === current.attemptToken &&
                        slot.successor?.repairSequence !== undefined;
                    return isLive() && slot.current === current && (!slot.successor || queuedRepair);
                }
                try {
                    await this.sendAssetResponse(peerId, hash, entry, current, isCurrent);
                } catch (error) {
                    if (!slot.successor) {
                        throw error;
                    }
                }
                if (!isLive() || !slot.successor) {
                    return;
                }
                slot.current = slot.successor;
                slot.successor = undefined;
            }
        } finally {
            serving.delete(hash);
            if (serving.size === 0 && this.servingHashesByPeer.get(peerId) === serving) {
                this.servingHashesByPeer.delete(peerId);
            }
        }
    }

    private async sendAssetResponse(
        peerId: PeerId,
        hash: string,
        entry: DurableAssetCacheEntry,
        request: ResponseRequest,
        isCurrent: () => boolean
    ): Promise<void> {
        const { blob, name } = entry;
        const chunkCount = Math.ceil(blob.size / ASSET_CHUNK_SIZE);
        const manifest: AssetManifest = {
            hash,
            size: blob.size,
            chunkSize: ASSET_CHUNK_SIZE,
            chunkCount,
            name,
            mime: blob.type || 'application/octet-stream',
            integrityVersion: request.integrityVersion,
        };

        // The manifest must land before its chunks: a chunk for a hash with no
        // manifest is rejected by `handleChunk`.
        if (!isCurrent()) {
            return;
        }
        await this.peerManager.sendCrdtSync({
            peerId,
            message: {
                type: 'crdt-sync',
                docId: DOC_ID_ASSET,
                data: JSON.stringify({
                    type: 'asset.manifest',
                    manifest,
                    attemptToken: request.attemptToken,
                } satisfies AssetControlMessage),
            },
        });

        // Send requested chunks (or all if none specified). `missingChunks` is
        // remote input: an unbounded, duplicate-laden or out-of-range list would
        // otherwise drive an arbitrarily long slice-encode-send loop on this
        // peer. Bound while filtering, never before: deduplicating first would
        // materialize a `Set` at the sender's declared cardinality, which the
        // CRDT framing lets reach tens of millions of elements.
        const chunksToSend = request.missingChunks
            ? boundedChunkIndices(request.missingChunks, chunkCount)
            : Array.from({ length: chunkCount }, (_, index1) => index1);

        for (const index of chunksToSend) {
            if (!isCurrent()) {
                return;
            }
            const start = index * ASSET_CHUNK_SIZE;
            const end = Math.min(start + ASSET_CHUNK_SIZE, blob.size);
            const slice = blob.slice(start, end);
            const buffer = await slice.arrayBuffer();
            if (!isCurrent()) {
                return;
            }
            const base64 = arrayBufferToBase64(buffer);
            const digest =
                request.integrityVersion === ASSET_CHUNK_INTEGRITY_VERSION
                    ? await hashBytes(new Uint8Array(buffer))
                    : undefined;
            if (!isCurrent()) {
                return;
            }

            await this.peerManager.sendCrdtSyncBuffered({
                peerId,
                message: {
                    type: 'crdt-sync',
                    docId: DOC_ID_ASSET,
                    data: JSON.stringify({
                        type: 'asset.chunk',
                        attemptToken: request.attemptToken,
                        hash,
                        index,
                        data: base64,
                        digest,
                        repairSequence: request.repairSequence,
                    } satisfies AssetControlMessage),
                },
            });
        }
    }

    private handleManifest(peerId: PeerId, manifest: AssetManifest, attemptToken?: string): void {
        if (this.disposed) {
            return;
        }
        const attempt = this.receiveAttempts.get(manifest.hash);
        if (
            !attempt?.requestIssued ||
            attempt.assembling ||
            (attemptToken !== undefined && attemptToken !== attempt.token)
        ) {
            return;
        }
        // Already have the asset — nothing to fetch.
        if (this.localAssets.has(manifest.hash) || this.durableAssetCache.has(manifest.hash)) {
            return;
        }

        // Ignore manifests for hashes this peer never requested. An incoming
        // manifest must answer an outstanding requestAsset, otherwise a remote
        // peer could spin up an arbitrary number of transfer slots we never
        // asked for (unsolicited-manifest memory DoS).
        if (!this.requestedHashes.has(manifest.hash)) {
            return;
        }

        // First-responder-wins: once a transfer is in flight for this hash, the
        // chosen manifest is locked in and later manifests (from other peers)
        // are ignored. Without this, every peer's manifest would overwrite the
        // slot and reset progress, fanning out the transfer to O(N) responders.
        if (this.incomingTransfers.has(manifest.hash)) {
            return;
        }

        // The outstanding marker stays until the transfer terminates (see
        // `requestedHashes`); duplicate and stale manifests are already excluded
        // by the in-flight check above.
        const partial = attempt.partial;
        if (
            partial &&
            (attemptToken === undefined ||
                (!attempt.restored && partial.peerId !== peerId) ||
                !sameGeometry(partial.manifest, manifest) ||
                (attempt.restored && manifest.integrityVersion !== ASSET_CHUNK_INTEGRITY_VERSION))
        ) {
            // Retire the selective attempt before its ordinary budgeted failure.
            // The scheduler's next eligible request starts a full transfer.
            attempt.partial = undefined;
            this.abortTransfer(manifest.hash, 'the resumed transfer requires a fresh full request');
            return;
        }
        attempt.partial = undefined;
        const transfer: IncomingTransfer = {
            manifest,
            peerId,
            attemptToken,
            chunks: partial?.chunks ?? new Map<number, Uint8Array>(),
            receivedBitmap: partial?.receivedBitmap ?? new Set<number>(),
            pendingIndices: new Map(),
        };
        this.incomingTransfers.set(manifest.hash, transfer);
        if (manifest.integrityVersion === ASSET_CHUNK_INTEGRITY_VERSION) {
            transfer.journalReady = (async () => {
                if (attempt.persistenceUnavailable) {
                    throw new Error('Asset resume storage is unavailable; verified progress cannot be committed');
                }
                if (!attempt.journal) {
                    const metadata = await this.resumeRepository.begin(
                        manifest,
                        attempt.token,
                        this.resumeAuthority(manifest.hash, attempt)
                    );
                    this.recordJournal(manifest.hash, attempt, metadata);
                }
            })();
            void transfer.journalReady.catch(() => undefined);
        }

        // Progress: restart the no-progress clock against the first chunk.
        this.armStallTimer(manifest.hash);
    }

    private async handleChunk(
        peerId: PeerId,
        hash: string,
        index: number,
        base64Data: unknown,
        attemptToken?: string,
        expectedDigest?: unknown,
        repairSequence?: number
    ): Promise<void> {
        if (this.disposed) {
            return;
        }
        // Reject chunks for a hash with no in-flight (requested) transfer. This
        // covers chunks arriving before/without a manifest, chunks from peers
        // that lost the first-responder race, and chunks for assets we already
        // hold or never asked for.
        const transfer = this.incomingTransfers.get(hash);
        if (!transfer || transfer.peerId !== peerId || transfer.attemptToken !== attemptToken) {
            return;
        }

        const { manifest } = transfer;
        const attempt = this.receiveAttempts.get(hash);
        if (!attempt) {
            return;
        }
        try {
            await transfer.journalReady;
        } catch (error) {
            if (this.attemptIsCurrent(hash, attempt)) {
                this.abortTransfer(hash, `resume storage failed (${describeError(error)})`, true);
            }
            return;
        }
        if (!this.attemptIsCurrent(hash, attempt) || this.incomingTransfers.get(hash) !== transfer) {
            return;
        }

        // Reject out-of-range indices. A malicious peer could otherwise store
        // chunks at arbitrary indices (including indices >= chunkCount),
        // growing transfer.chunks without bound.
        if (!Number.isInteger(index) || index < 0 || index >= manifest.chunkCount) {
            this.abortTransfer(hash, `chunk ${index} is outside the declared range`);
            return;
        }

        // Bound the payload before decoding it, not after. Decoding allocates
        // the full chunk, so a payload that is certain to be refused still costs
        // its own decoded size first — repeatable at line rate. The encoded
        // length is an exact function of the decoded length, so the declared
        // chunk size can be enforced on the string itself.
        if (typeof base64Data !== 'string') {
            this.abortTransfer(hash, `chunk ${index} payload is not a string`);
            return;
        }
        if (base64Data.length > base64LengthFor(manifest.chunkSize)) {
            this.abortTransfer(hash, `chunk ${index} encodes more than the declared chunk size ${manifest.chunkSize}`);
            return;
        }

        let data: Uint8Array;
        try {
            data = base64ToBytes(base64Data);
        } catch {
            this.abortTransfer(hash, `chunk ${index} is not valid base64`);
            return;
        }

        // The encoded bound admits one trailing padding group, so the decoded
        // length is still checked exactly against the manifest.
        if (data.byteLength > manifest.chunkSize) {
            this.abortTransfer(
                hash,
                `chunk ${index} is ${data.byteLength} bytes, over the declared chunk size ${manifest.chunkSize}`
            );
            return;
        }

        // Whether this chunk is new decides whether the stall clock restarts: a
        // duplicate is not progress, and re-arming on one lets a peer replaying
        // a single already-received index below the deadline pin the transfer —
        // and with it the hash's outstanding marker — for the whole session.
        const receivedBefore = transfer.receivedBitmap.size;
        if (transfer.receivedBitmap.has(index)) {
            return;
        }
        if (manifest.integrityVersion === ASSET_CHUNK_INTEGRITY_VERSION) {
            if (attempt.badIndices.has(index) && attempt.badIndices.get(index) !== repairSequence) {
                return;
            }
            const expectedSize = Math.min(manifest.chunkSize, manifest.size - index * manifest.chunkSize);
            const digest = await hashBytes(data);
            if (!this.attemptIsCurrent(hash, attempt) || this.incomingTransfers.get(hash) !== transfer) {
                return;
            }
            if (data.byteLength !== expectedSize || !isChunkDigest(expectedDigest) || digest !== expectedDigest) {
                this.requestChunkRepair(hash, index, transfer, attempt);
                return;
            }
            try {
                if (!attempt.journal) {
                    throw new Error('Verified transfer has no resume journal');
                }
                const metadata = await this.resumeRepository.append(
                    attempt.journal,
                    index,
                    data,
                    digest,
                    this.resumeAuthority(hash, attempt)
                );
                this.recordJournal(hash, attempt, metadata);
            } catch (error) {
                if (this.attemptIsCurrent(hash, attempt)) {
                    this.abortTransfer(hash, `resume storage failed (${describeError(error)})`, true);
                }
                return;
            }
            if (!this.attemptIsCurrent(hash, attempt)) {
                return;
            }
            attempt.badIndices.delete(index);
        }
        transfer.chunks.set(index, data);
        transfer.receivedBitmap.add(index);
        const progressed = transfer.receivedBitmap.size > receivedBefore;

        this.callbacks.onProgress(hash, transfer.receivedBitmap.size, manifest.chunkCount);

        if (transfer.receivedBitmap.size === manifest.chunkCount) {
            // Completion is single-shot: the slot is released before the async
            // assembly is dispatched, so a duplicate completing chunk arriving
            // during the digest finds no transfer instead of launching a second
            // full-size reassembly. The captured `transfer` carries the chunks.
            this.clearStallTimer(hash);
            this.incomingTransfers.delete(hash);
            const attempt = this.receiveAttempts.get(hash);
            if (attempt) {
                attempt.assembling = true;
                attempt.partial = transfer;
                void this.assembleAsset(hash, transfer, attempt);
            }
            return;
        }

        if (progressed) {
            // Progress: restart the no-progress clock against the next chunk.
            this.armStallTimer(hash);
        }
    }

    private requestChunkRepair(hash: string, index: number, transfer: IncomingTransfer, attempt: ReceiveAttempt): void {
        if (attempt.repairSequence >= ASSET_REQUEST_MAX_ATTEMPTS) {
            this.abortTransfer(hash, `chunk ${index} failed its integrity check repeatedly`, true);
            return;
        }
        const sequence = ++attempt.repairSequence;
        attempt.badIndices.set(index, sequence);
        for (const pending of attempt.badIndices.keys()) {
            attempt.badIndices.set(pending, sequence);
        }
        // A local transport can deliver the repair before this handler returns.
        // Its reservation must survive the rejected frame's finalizer.
        transfer.pendingIndices.delete(index);
        void this.peerManager
            .sendCrdtSync({
                peerId: transfer.peerId,
                message: {
                    type: 'crdt-sync',
                    docId: DOC_ID_ASSET,
                    data: JSON.stringify({
                        type: 'asset.request',
                        hash,
                        missingChunks: [...attempt.badIndices.keys()],
                        attemptToken: attempt.token,
                        integrityVersion: ASSET_CHUNK_INTEGRITY_VERSION,
                        repairSequence: sequence,
                    } satisfies AssetControlMessage),
                },
            })
            .catch((error: unknown) => {
                if (this.attemptIsCurrent(hash, attempt)) {
                    this.abortTransfer(hash, `chunk repair request failed (${describeError(error)})`, true);
                }
            });
    }

    /**
     * Turn a fully-received transfer into a verified local asset.
     *
     * The caller has already released the transfer slot and cleared the stall
     * timer, so nothing else will ever end this hash: every exit here must be
     * terminal *and* reported. A silent return would leave the hash outstanding
     * with no timer armed — unrecoverable even by the stall path — which is why
     * the missing-chunk case and every rejection (a digest or `arrayBuffer` over
     * a half-gigabyte blob can fail on memory alone) route through
     * `abortTransfer` rather than escaping under the caller's `void`.
     */
    private async assembleAsset(hash: string, transfer: IncomingTransfer, attempt: ReceiveAttempt): Promise<void> {
        const isCurrent = () =>
            !this.disposed && attempt.lifetime === this.transferLifetime && this.receiveAttempts.get(hash) === attempt;
        try {
            const sortedChunks: Uint8Array[] = [];
            for (let index = 0; index < transfer.manifest.chunkCount; index++) {
                const chunk = transfer.chunks.get(index);
                if (!chunk) {
                    this.abortTransfer(hash, `chunk ${index} was missing at assembly`);
                    return;
                }
                sortedChunks.push(chunk);
            }

            const totalSize = sortedChunks.reduce((sum, context) => sum + context.length, 0);
            if (totalSize !== transfer.manifest.size) {
                this.abortTransfer(hash, 'assembled size differs from the manifest');
                return;
            }
            const assembled = new Uint8Array(totalSize);
            let offset = 0;
            for (const chunk of sortedChunks) {
                assembled.set(chunk, offset);
                offset += chunk.length;
            }

            const blob = new Blob([assembled], { type: transfer.manifest.mime });

            // Verify integrity before accepting the asset.
            const actualHash = await hashBlob(blob);
            if (!isCurrent()) {
                return;
            }
            if (actualHash !== hash) {
                this.abortTransfer(hash, `integrity check failed (received ${actualHash})`);
                return;
            }
            await this.publishVerifiedAsset(hash, blob, transfer.manifest.name, attempt);
        } catch (error) {
            if (isCurrent()) {
                this.abortTransfer(hash, `assembly failed (${describeError(error)})`, true);
            }
        }
    }
}

/** Message text for a caught unknown, without laundering it through a cast. */
function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Encoded length of `byteLength` bytes of base64: four characters per
 * three-byte group, the last group padded. Exact, so it bounds a chunk payload
 * before decoding without refusing any legally-sized one.
 */
function base64LengthFor(byteLength: number): number {
    return 4 * Math.ceil(byteLength / 3);
}

/**
 * Collect the chunk indices a requester actually asked for, bounded as they are
 * read.
 *
 * The input is remote and its length is only bounded by the CRDT channel's
 * reassembly ceiling — tens of millions of elements. Retention is therefore
 * capped at `chunkCount` entries regardless of input length, and the pass stops
 * as soon as the whole asset is covered.
 */
function boundedChunkIndices(requested: readonly unknown[], chunkCount: number): number[] {
    const selected = new Set<number>();
    for (const value of requested) {
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value >= chunkCount) {
            continue;
        }
        selected.add(value);
        if (selected.size === chunkCount) {
            break;
        }
    }
    return [...selected];
}

/**
 * Whether a remote-supplied `missingChunks` field is a list worth reading. Its
 * elements stay `unknown`: they are validated one at a time in
 * {@link boundedChunkIndices}, never trusted in bulk.
 */
function isNonEmptyIndexList(value: unknown): value is readonly unknown[] {
    return Array.isArray(value) && value.length > 0;
}

/**
 * Validate a manifest's declared dimensions before committing to a transfer.
 *
 * The manifest is attacker-controlled: every later chunk is bounds-checked
 * against `chunkCount` and `chunkSize`, so an inconsistent or unbounded
 * manifest is itself a memory-DoS vector. Reject anything non-integral,
 * negative, mutually inconsistent, outside the accepted chunk-size range, or
 * over the hard size ceiling — plus any metadata string a sender could inflate,
 * since the name is retained with the assembled asset.
 */
function isManifestSane(manifest: unknown): manifest is AssetManifest {
    if (!isRecord(manifest) || typeof manifest.hash !== 'string') {
        return false;
    }
    const { size, chunkSize, chunkCount, name, mime } = manifest;
    if ('integrityVersion' in manifest && manifest.integrityVersion !== ASSET_CHUNK_INTEGRITY_VERSION) {
        return false;
    }
    if (typeof size !== 'number' || typeof chunkSize !== 'number' || typeof chunkCount !== 'number') {
        return false;
    }

    if (typeof name !== 'string' || name.length > MAX_ASSET_NAME_LEN) {
        return false;
    }
    if (typeof mime !== 'string' || mime.length > MAX_ASSET_MIME_LEN) {
        return false;
    }
    // Size 0 is refused rather than accepted: a zero-byte asset yields
    // `chunkCount: 0`, and completion is only ever evaluated when a chunk lands,
    // so such a transfer could not finish — it would occupy a slot until the
    // stall deadline and then abort. No sender this app runs mints one.
    if (!Number.isInteger(size) || size <= 0 || size > MAX_ASSET_SIZE) {
        return false;
    }
    // Bounded from both ends: the ceiling stops one chunk from claiming the
    // whole byte budget, and the floor stops a `chunkSize: 1` manifest from
    // declaring one Map+Set slot per byte of an otherwise legal size.
    if (!Number.isInteger(chunkSize) || chunkSize < MIN_ASSET_CHUNK_SIZE || chunkSize > MAX_ASSET_CHUNK_SIZE) {
        return false;
    }
    if (!Number.isInteger(chunkCount) || chunkCount < 1) {
        return false;
    }
    // chunkCount must be exactly the number of chunkSize-sized pieces that
    // cover `size`, so a manifest can't declare more chunks than its size needs.
    if (chunkCount !== Math.ceil(size / chunkSize)) {
        return false;
    }
    return true;
}

/** Hash a blob using SHA-256 (browser-native). BLAKE3 can be added via wasm. */
async function hashBlob(blob: Blob): Promise<string> {
    const buffer = await blob.arrayBuffer();
    return hashBytes(new Uint8Array(buffer));
}

async function hashBytes(data: Uint8Array): Promise<string> {
    const bytes = new Uint8Array(data.byteLength);
    bytes.set(data);
    const hashBuffer = await crypto.subtle.digest('SHA-256', bytes);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return `sha256:${hashArray.map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function isChunkDigest(value: unknown): value is string {
    return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
    return bytesToBase64(new Uint8Array(buffer));
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAttemptToken(value: unknown): value is string {
    return (
        typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
    );
}

function sameGeometry(previous: AssetManifest, current: AssetManifest): boolean {
    return (
        previous.hash === current.hash &&
        previous.size === current.size &&
        previous.chunkSize === current.chunkSize &&
        previous.chunkCount === current.chunkCount &&
        previous.integrityVersion === current.integrityVersion
    );
}
