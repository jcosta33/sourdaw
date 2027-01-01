import { type PeerId, type PeerMessage } from '../models/CollaborationTypes';
import {
    createDurableAssetRepository,
    type DurableAssetCommitProof,
    type DurableAssetRepository,
    type PromoteStagedAssetResult,
    type ReleaseOwnedAssetResult,
    type ReleaseStagedAssetResult,
    type ReleaseStagedAssetsResult,
    type RebindDurableAssetOwnerResult,
    type ReopenDurableAssetResult,
    type ReopenStagedAssetResult,
    type StagedAssetBinding,
} from '../repositories/durableAssetRepository';
import { type PeerConnectionManager } from '../repositories/peerConnection';

import {
    DurableAssetOwnership,
    type DurableAssetStageOptions,
    type DurableOwnerRecoveryAuthority,
} from './assetTransfer/durableAssetOwnership';
import { DurableOwnerHandoff } from './assetTransfer/durableOwnerHandoff';
import { TransferFailureControl } from './assetTransfer/failureTimers';
import { AssetIncomingChunks } from './assetTransfer/incomingChunks';
import { LocalAssetRegistry } from './assetTransfer/localAssets';
import { AssetReceivePath } from './assetTransfer/receivePath';
import { AssetServePath } from './assetTransfer/servePath';
import {
    transferState,
    type AssetTransferCallbacks,
    type AssetTransferDurabilityOptions,
    type AssetTransferState,
} from './assetTransfer/transferState';

export { ASSET_TRANSFER_STALL_TIMEOUT_MS } from './assetTransfer/failureTimers';
export type { AssetManifest } from './assetTransfer/wire';

/**
 * Content-addressed asset transfer over WebRTC data channels.
 *
 * Assets are identified by BLAKE3 hash (or SHA-256 as fallback in browser).
 * Transfer is chunked with bitmap-based resume.
 */
export class AssetTransfer {
    private readonly state: AssetTransferState;
    private readonly durableOwnership: DurableAssetOwnership;
    private readonly ownerHandoff: DurableOwnerHandoff;
    private readonly localRegistry: LocalAssetRegistry;
    private readonly failures: TransferFailureControl;
    private readonly receive: AssetReceivePath;
    private readonly incoming: AssetIncomingChunks;

    constructor(
        peerManager: PeerConnectionManager,
        callbacks: AssetTransferCallbacks,
        ownerId: string,
        durableAssets: DurableAssetRepository = createDurableAssetRepository(ownerId),
        durabilityOptions: AssetTransferDurabilityOptions = {}
    ) {
        this.state = transferState.createAssetTransferState({
            peerManager,
            callbacks,
            ownerId,
            durableAssets,
            durabilityOptions,
        });
        this.durableOwnership = new DurableAssetOwnership(this.state);
        this.ownerHandoff = new DurableOwnerHandoff(this.state, this.durableOwnership);
        this.localRegistry = new LocalAssetRegistry(this.state, this.durableOwnership, (hash) => this.getAsset(hash));
        this.failures = new TransferFailureControl(this.state);
        const serve = new AssetServePath(this.state, this.durableOwnership, this.localRegistry);
        this.receive = new AssetReceivePath({
            state: this.state,
            localAssets: this.localRegistry,
            failures: this.failures,
            reopenDurableAsset: (hash) => this.reopenDurableAsset(hash),
        });
        this.incoming = new AssetIncomingChunks({
            state: this.state,
            localAssets: this.localRegistry,
            failures: this.failures,
            serve,
            receive: this.receive,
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
        transferState.disposeAssetTransferState(this.state);
    }

    /** Register a local asset (e.g. after recording or importing). */
    addLocalAsset(blob: Blob, name: string): Promise<string> {
        return this.localRegistry.addLocalAsset(blob, name);
    }

    /** Stage an import in this live Collaboration session until commit or cancellation. */
    stageLocalAsset(blob: Blob, name: string): Promise<{ hash: string; leaseId: string }> {
        return this.localRegistry.stageLocalAsset(blob, name);
    }

    /** Release one unresolved live-session staging reference. */
    releaseStagedAsset(leaseId: string): void {
        this.localRegistry.releaseStagedAsset(leaseId);
    }

    /** Promote one live-session staging reference to committed availability. */
    promoteStagedAsset(leaseId: string): boolean {
        return this.localRegistry.promoteStagedAsset(leaseId);
    }

    /** Stage a caller-keyed restartable original. */
    stageDurableAsset(
        blob: Blob,
        name: string,
        leaseId: string,
        options: DurableAssetStageOptions = {}
    ): Promise<{ hash: string; leaseId: string }> {
        return this.durableOwnership.stageDurableAsset(blob, name, leaseId, options);
    }

    /** Keep one caller-owned staged lease live while its transport object is replaced. */
    protectDurableStagedAssetAcrossTransfer(leaseId: string): void {
        this.durableOwnership.protectDurableStagedAssetAcrossTransfer(leaseId);
    }

    /** Verify and reopen one exact staged original after owner recreation. */
    reopenDurableStagedAsset(leaseId: string, expectedHash: string): Promise<ReopenStagedAssetResult> {
        return this.durableOwnership.reopenDurableStagedAsset(leaseId, expectedHash);
    }

    /** Verify and reopen one project-owned original after owner recreation. */
    reopenDurableAsset(hash: string): Promise<ReopenDurableAssetResult> {
        return this.durableOwnership.reopenDurableAsset(hash);
    }

    /** Release one hash-bound staging reference exactly once. */
    releaseDurableStagedAsset(leaseId: string, expectedHash: string): Promise<ReleaseStagedAssetResult> {
        return this.durableOwnership.releaseDurableStagedAsset(leaseId, expectedHash);
    }

    /** Atomically release a complete prepared resource set or leave every lease staged. */
    releaseDurableStagedAssets(bindings: readonly StagedAssetBinding[]): Promise<ReleaseStagedAssetsResult> {
        return this.durableOwnership.releaseDurableStagedAssets(bindings);
    }

    /** Promote one hash-bound staging reference exactly once. */
    promoteDurableStagedAsset(leaseId: string, expectedHash: string): Promise<PromoteStagedAssetResult> {
        return this.durableOwnership.promoteDurableStagedAsset(leaseId, expectedHash);
    }

    /** Persist exact committed-asset promotion ownership before the project transaction starts. */
    prepareDurablePromotionRecovery(
        recoveryId: string,
        bindings: readonly StagedAssetBinding[],
        commitProof?: DurableAssetCommitProof
    ) {
        return this.durableOwnership.prepareDurablePromotionRecovery(recoveryId, bindings, commitProof);
    }

    /** Make a prepared promotion restart-executable after the command returns durable commit proof. */
    commitDurablePromotionRecovery(recoveryId: string) {
        return this.durableOwnership.commitDurablePromotionRecovery(recoveryId);
    }

    /** Prove every committed lease promoted before retiring its durable recovery journal. */
    completeDurablePromotionRecovery(recoveryId: string) {
        return this.durableOwnership.completeDurablePromotionRecovery(recoveryId);
    }

    /** Retire a pre-commit recovery claim before releasing its staged leases. */
    cancelDurablePromotionRecovery(recoveryId: string) {
        return this.durableOwnership.cancelDurablePromotionRecovery(recoveryId);
    }

    /** Persist exact staged-asset cleanup ownership before a terminal caller may disappear. */
    prepareDurableCleanupRecovery(recoveryId: string, bindings: readonly StagedAssetBinding[]) {
        return this.durableOwnership.prepareDurableCleanupRecovery(recoveryId, bindings);
    }

    /** Atomically replace a pre-commit promotion claim with exact restart-safe cleanup ownership. */
    transitionDurablePromotionRecoveryToCleanup(recoveryId: string, bindings: readonly StagedAssetBinding[]) {
        return this.durableOwnership.transitionDurablePromotionRecoveryToCleanup(recoveryId, bindings);
    }

    /** Release every cleanup-owned lease and retire its journal atomically. */
    completeDurableCleanupRecovery(recoveryId: string) {
        return this.durableOwnership.completeDurableCleanupRecovery(recoveryId);
    }

    /** Release this project identity's durable reference without affecting another project. */
    releaseDurableAsset(hash: string): Promise<ReleaseOwnedAssetResult> {
        return this.durableOwnership.releaseDurableAsset(hash);
    }

    /** Journal the exact provisional-to-project handoff before CRDT persistence begins. */
    prepareDurableOwnerRebind(nextOwnerId: string) {
        return this.ownerHandoff.prepareDurableOwnerRebind(nextOwnerId);
    }

    /** Commit a journaled handoff after CRDT persistence has adopted the project owner. */
    commitDurableOwnerRebind(nextOwnerId: string): Promise<RebindDurableAssetOwnerResult> {
        return this.ownerHandoff.commitDurableOwnerRebind(nextOwnerId);
    }

    /** Resume target-keyed owner handoffs only while the exact persisted project load stays authoritative. */
    resumeDurableOwnerRebindsAfterProjectLoad(authority: DurableOwnerRecoveryAuthority): Promise<void> {
        return this.ownerHandoff.resumeDurableOwnerRebindsAfterProjectLoad(authority);
    }

    hasAsset(hash: string): boolean {
        return this.localRegistry.hasAsset(hash);
    }

    getAsset(hash: string): Blob | undefined {
        return this.localRegistry.getAsset(hash);
    }

    /** Carry a verified resident original forward when opening an older project. */
    retainLocalOriginal(hash: string): Promise<boolean> {
        return this.localRegistry.retainLocalOriginal(hash);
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
        this.receive.requestAsset(hash);
    }

    handleMessage(peerId: PeerId, message: PeerMessage): Promise<void> {
        return this.incoming.handleMessage(peerId, message);
    }

    /** Explicit cancellation deletes its exact generation without changing peer failures or reporting one. */
    cancelAssetRequest(hash: string): Promise<void> {
        return this.failures.cancelAssetRequest(hash);
    }

    /** Cancel all outbound serves, inbound transfers, and retained partials for a removed peer. */
    cancelPeerTransfers(peerId: PeerId): void {
        if (this.state.disposed) {
            return;
        }
        const serving = this.state.servingHashesByPeer.get(peerId);
        if (serving) {
            serving.clear();
            this.state.servingHashesByPeer.delete(peerId);
        }

        const inboundHashes = new Set<string>();
        for (const [hash, transfer] of this.state.incomingTransfers) {
            if (transfer.peerId === peerId) {
                inboundHashes.add(hash);
            }
        }
        for (const [hash, attempt] of this.state.receiveAttempts) {
            if (attempt.partial?.peerId === peerId) {
                inboundHashes.add(hash);
            }
        }
        for (const hash of inboundHashes) {
            this.failures.abortTransfer(hash, 'the sending peer was removed', false, 'cancelled');
        }

        for (const [hash, retained] of this.state.retainedTransfers) {
            if (retained.transfer.peerId === peerId) {
                clearTimeout(retained.timer);
                this.state.retainedTransfers.delete(hash);
            }
        }
    }
}
