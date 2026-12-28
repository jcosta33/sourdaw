import { durableAssetOwnerResolution } from '../../repositories/durableAssetOwnerResolution';
import {
    createDurableAssetRepository,
    type DurableAssetCommitProof,
    type DurableAssetRecoveryFence,
    type DurableAssetRepository,
    type PromoteStagedAssetResult,
    type ReleaseOwnedAssetResult,
    type ReleaseStagedAssetResult,
    type ReleaseStagedAssetsResult,
    type ReopenDurableAssetResult,
    type ReopenStagedAssetResult,
    type StagedAssetBinding,
} from '../../repositories/durableAssetRepository';
import { durableAssetCommitProof } from '../configureDurableAssetCommitProof';

import { durableOwnerRegistry } from './durableOwnerRegistry';
import { type AssetTransferState } from './transferState';

export type DurableAssetStageOptions = {
    protectAcrossTransfer?: boolean;
};

export type DurableOwnerRecoveryAuthority = {
    readonly ownerId: string;
    readonly isCurrent: () => boolean;
    readonly signal: AbortSignal;
};

export class DurableOwnerRecoveryCancelled extends Error {}

export type OwnerOperationOptions = {
    allowDisposed?: boolean;
    resumeOwnerRebinds?: boolean;
    resumeRecoveries?: boolean;
    recoveryAuthority?: DurableOwnerRecoveryAuthority;
};

export class DurableAssetOwnership {
    private readonly state: AssetTransferState;

    constructor(state: AssetTransferState) {
        this.state = state;
    }

    /** Stage a caller-keyed restartable original for future #2648 integration. */
    async stageDurableAsset(
        blob: Blob,
        name: string,
        leaseId: string,
        options: DurableAssetStageOptions = {}
    ): Promise<{ hash: string; leaseId: string }> {
        this.state.protectedStageRecoveryIds.add(durableOwnerRegistry.getDefaultStageRecoveryId(leaseId));
        return this.runOwnerOperation(async (durableAssets) => {
            if (!this.state.durableStagingReady) {
                throw new Error('Durable asset staging is unavailable until synchronized owner persistence completes');
            }
            const staged = await durableAssets.stageAsset(leaseId, blob, name);
            const recoveryId = durableOwnerRegistry.getDefaultStageRecoveryId(staged.leaseId);
            if (options.protectAcrossTransfer) {
                // Register while this owner's durable operation is still held.
                // A replacement transfer's startup recovery is serialized
                // behind this point and therefore cannot release the stage in
                // the gap between durable commit and the caller receiving it.
                durableOwnerRegistry.protectLiveStageRecovery(this.state.ownerId, recoveryId);
            }
            if (!this.state.disposed) {
                this.state.protectedStageRecoveryIds.add(recoveryId);
                this.state.durableAssetCache.set(staged.hash, { blob: staged.blob, name: staged.name });
            }
            return { hash: staged.hash, leaseId: staged.leaseId };
        });
    }

    /** Keep one caller-owned staged lease live while its transport object is replaced. */
    protectDurableStagedAssetAcrossTransfer(leaseId: string): void {
        if (this.state.disposed) {
            throw new Error('AssetTransfer is disposed');
        }
        const recoveryId = durableOwnerRegistry.getDefaultStageRecoveryId(leaseId);
        this.state.protectedStageRecoveryIds.add(recoveryId);
        durableOwnerRegistry.protectLiveStageRecovery(this.state.ownerId, recoveryId);
    }

    /** Verify and reopen one exact staged original after owner recreation. */
    async reopenDurableStagedAsset(leaseId: string, expectedHash: string): Promise<ReopenStagedAssetResult> {
        // Possession of the exact lease/hash pair is the live caller renewing
        // ownership of a pending stage after recreation. Protect its default
        // release claim before startup recovery can treat it as abandoned.
        const defaultRecoveryId = durableOwnerRegistry.getDefaultStageRecoveryId(leaseId);
        this.state.protectedStageRecoveryIds.add(defaultRecoveryId);
        return this.runOwnerOperation(async (durableAssets) => {
            const result = await durableAssets.reopenStagedAsset(leaseId, expectedHash);
            if (result.status === 'failed') {
                if (result.reason !== 'lease-hash-mismatch' && result.reason !== 'lease-owner-mismatch') {
                    this.state.protectedStageRecoveryIds.delete(defaultRecoveryId);
                    durableOwnerRegistry.releaseLiveStageRecovery(defaultRecoveryId);
                }
            }
            if (result.status === 'opened' && !this.state.disposed) {
                this.state.durableAssetCache.set(result.hash, { blob: result.blob, name: result.name });
            }
            return result;
        });
    }

    /** Verify and reopen one project-owned original after owner recreation. */
    async reopenDurableAsset(hash: string): Promise<ReopenDurableAssetResult> {
        return this.runOwnerOperation(async (durableAssets) => {
            const result = await durableAssets.reopenDurableAsset(hash);
            if (result.status === 'opened' && !this.state.disposed) {
                this.state.durableAssetCache.set(result.hash, { blob: result.blob, name: result.name });
            }
            return result;
        });
    }

    /** Release one hash-bound staging reference exactly once. */
    async releaseDurableStagedAsset(leaseId: string, expectedHash: string): Promise<ReleaseStagedAssetResult> {
        const defaultRecoveryId = durableOwnerRegistry.getDefaultStageRecoveryId(leaseId);
        this.state.protectedStageRecoveryIds.add(defaultRecoveryId);
        const result = await this.runOwnerOperation(async (durableAssets) => {
            const released = await durableAssets.releaseStagedAsset(leaseId, expectedHash);
            if (!this.state.disposed && released.status === 'released' && !released.ownerRetained) {
                this.state.durableAssetCache.delete(released.hash);
            }
            return released;
        });
        if (result.status !== 'failed') {
            this.state.protectedStageRecoveryIds.delete(defaultRecoveryId);
            durableOwnerRegistry.releaseLiveStageRecovery(defaultRecoveryId);
        }
        return result;
    }

    /** Atomically release a complete prepared resource set or leave every lease staged. */
    async releaseDurableStagedAssets(bindings: readonly StagedAssetBinding[]): Promise<ReleaseStagedAssetsResult> {
        const defaultRecoveryIds = bindings.map((binding) =>
            durableOwnerRegistry.getDefaultStageRecoveryId(binding.leaseId)
        );
        for (const recoveryId of defaultRecoveryIds) {
            this.state.protectedStageRecoveryIds.add(recoveryId);
        }
        const result = await this.runOwnerOperation(async (durableAssets) => {
            const released = await durableAssets.releaseStagedAssets(bindings);
            if (!this.state.disposed && released.status === 'released') {
                for (const release of released.releases) {
                    if (release.status === 'released' && !release.ownerRetained) {
                        this.state.durableAssetCache.delete(release.hash);
                    }
                }
            }
            return released;
        });
        if (result.status !== 'failed') {
            for (const recoveryId of defaultRecoveryIds) {
                this.state.protectedStageRecoveryIds.delete(recoveryId);
                durableOwnerRegistry.releaseLiveStageRecovery(recoveryId);
            }
        }
        return result;
    }

    /** Promote one hash-bound staging reference exactly once. */
    async promoteDurableStagedAsset(leaseId: string, expectedHash: string): Promise<PromoteStagedAssetResult> {
        const defaultRecoveryId = durableOwnerRegistry.getDefaultStageRecoveryId(leaseId);
        this.state.protectedStageRecoveryIds.add(defaultRecoveryId);
        const result = await this.runOwnerOperation(async (durableAssets) => {
            const promoted = await durableAssets.promoteStagedAsset(leaseId, expectedHash);
            if (!this.state.disposed && promoted.status !== 'failed') {
                this.state.durableAssetCache.set(promoted.hash, { blob: promoted.blob, name: promoted.name });
            }
            return promoted;
        });
        if (result.status !== 'failed') {
            this.state.protectedStageRecoveryIds.delete(defaultRecoveryId);
            durableOwnerRegistry.releaseLiveStageRecovery(defaultRecoveryId);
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
                const bindingRecoveryId = durableOwnerRegistry.getDefaultStageRecoveryId(binding.leaseId);
                this.state.protectedStageRecoveryIds.delete(bindingRecoveryId);
                durableOwnerRegistry.releaseLiveStageRecovery(bindingRecoveryId);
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
                const bindingRecoveryId = durableOwnerRegistry.getDefaultStageRecoveryId(binding.leaseId);
                this.state.protectedStageRecoveryIds.delete(bindingRecoveryId);
                durableOwnerRegistry.releaseLiveStageRecovery(bindingRecoveryId);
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

    runOwnerOperation<Result>(
        operation: (durableAssets: DurableAssetRepository) => Promise<Result>,
        options: OwnerOperationOptions = {}
    ): Promise<Result> {
        const transferPredecessor = this.state.ownerOperationTail;
        const task = durableOwnerRegistry.runDurableOwnerOperation(async () => {
            await transferPredecessor;
            if (this.state.disposed && !options.allowDisposed) {
                throw new Error('AssetTransfer is disposed');
            }
            return this.executeOwnerOperation(operation, options);
        });
        this.state.ownerOperationTail = task.then(
            () => undefined,
            () => undefined
        );
        return task;
    }

    private async executeOwnerOperation<Result>(
        operation: (durableAssets: DurableAssetRepository) => Promise<Result>,
        options: OwnerOperationOptions
    ): Promise<Result> {
        const authority = options.recoveryAuthority;
        let recoveryFence: DurableAssetRecoveryFence | undefined;
        if (authority) {
            recoveryFence = {
                isCurrent: () => isRecoveryAuthorized(this.state, authority),
                signal: authority.signal,
            };
        }
        await this.resumeOwnerRebindsForOperation(options, recoveryFence);
        await this.resumeRecoveriesForOperation(options, recoveryFence);
        return operation(this.state.durableAssets);
    }

    private async resumeOwnerRebindsForOperation(
        options: OwnerOperationOptions,
        recoveryFence: DurableAssetRecoveryFence | undefined
    ): Promise<void> {
        if (
            !options.resumeOwnerRebinds ||
            !this.state.ownerRecoveryPending ||
            !isRecoveryAuthorized(this.state, options.recoveryAuthority)
        ) {
            return;
        }
        const recovery = await this.state.durableAssets.resumeOwnerRebinds(
            recoveryFence,
            durableOwnerRegistry.rebindLiveStageRecoveries
        );
        if (recovery.status === 'failed') {
            throw new Error(`Durable asset owner recovery failed: ${recovery.reason}`);
        }
        if (recovery.status === 'cancelled' || !isRecoveryAuthorized(this.state, options.recoveryAuthority)) {
            throw new DurableOwnerRecoveryCancelled();
        }
        this.state.ownerRecoveryPending = false;
    }

    private async resumeRecoveriesForOperation(
        options: OwnerOperationOptions,
        recoveryFence: DurableAssetRecoveryFence | undefined
    ): Promise<void> {
        if (!options.resumeRecoveries || !isRecoveryAuthorized(this.state, options.recoveryAuthority)) {
            return;
        }
        const protectedRecoveryIds = new Set<string>([
            ...this.state.protectedStageRecoveryIds,
            ...durableOwnerRegistry.getLiveStageRecoveries(this.state.ownerId),
        ]);
        const recovery = await this.state.durableAssets.resumeRecoveries(
            protectedRecoveryIds,
            durableAssetCommitProof.getDisposition,
            false,
            recoveryFence
        );
        if (recovery.status === 'failed') {
            throw new Error(`Durable asset promotion recovery failed: ${recovery.reason}`);
        }
        if (recovery.status === 'cancelled' || !isRecoveryAuthorized(this.state, options.recoveryAuthority)) {
            throw new DurableOwnerRecoveryCancelled();
        }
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
                let target = current;
                if (resolved.ownerId !== this.state.ownerId) {
                    target = createDurableAssetRepository(resolved.ownerId);
                }
                return operation(target);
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
                if (resolved.status === 'missing' || resolved.ownerId === this.state.ownerId) {
                    return operation(current);
                }
                return operation(createDurableAssetRepository(resolved.ownerId));
            },
            { resumeRecoveries: false }
        );
    }
}

function isRecoveryAuthorized(
    state: AssetTransferState,
    authority: DurableOwnerRecoveryAuthority | undefined
): boolean {
    if (!authority) {
        return true;
    }
    if (authority.signal.aborted) {
        return false;
    }
    if (authority.ownerId !== state.ownerId) {
        return false;
    }
    return authority.isCurrent();
}
