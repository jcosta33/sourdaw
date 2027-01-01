import { createDurableAssetPromotionRecoveryClaim } from './durableAssetPromotionRecoveryClaim';
import { createDurableAssetPromotionRecoveryCompletion } from './durableAssetPromotionRecoveryCompletion';
import { createDurableAssetPromotionRecoveryRecords } from './durableAssetPromotionRecoveryRecords';
import {
    type DurableAssetCommitDisposition,
    type DurableAssetCommitProof,
    type DurableAssetRecoveryFence,
    type PromoteStagedAssetResult,
    type ReleaseStagedAssetsResult,
    type ReopenDurableAssetResult,
    type StagedAssetBinding,
} from './durableAssetRepositoryContract';

/** Own crash-restart promotion or cleanup of exact durable leases without replaying their caller. */
export function createDurableAssetPromotionRecoveryLifecycle(
    ownerId: string,
    promoteStagedAsset: (
        leaseId: string,
        expectedHash: string,
        fence?: DurableAssetRecoveryFence
    ) => Promise<PromoteStagedAssetResult>,
    reopenDurableAsset: (hash: string) => Promise<ReopenDurableAssetResult>,
    releaseStagedAssets: (
        bindings: readonly StagedAssetBinding[],
        cleanupRecoveryId?: string,
        fence?: DurableAssetRecoveryFence
    ) => Promise<ReleaseStagedAssetsResult>
) {
    const records = createDurableAssetPromotionRecoveryRecords(ownerId);
    const claims = createDurableAssetPromotionRecoveryClaim(ownerId);
    const completion = createDurableAssetPromotionRecoveryCompletion(ownerId, {
        records,
        promoteStagedAsset,
        reopenDurableAsset,
        releaseStagedAssets,
    });

    return {
        async preparePromotionRecovery(
            recoveryId: string,
            bindings: readonly StagedAssetBinding[],
            commitProof?: DurableAssetCommitProof
        ) {
            return claims.prepareRecovery({ recoveryId, bindings, disposition: 'promote', commitProof });
        },

        async prepareCleanupRecovery(recoveryId: string, bindings: readonly StagedAssetBinding[]) {
            return claims.prepareRecovery({ recoveryId, bindings, disposition: 'release' });
        },

        async transitionPromotionRecoveryToCleanup(recoveryId: string, bindings: readonly StagedAssetBinding[]) {
            return claims.prepareRecovery({
                recoveryId,
                bindings,
                disposition: 'release',
                allowPromotionToCleanup: true,
            });
        },

        async commitPromotionRecovery(recoveryId: string) {
            return records.commitPromotionRecovery(recoveryId);
        },

        async completePromotionRecovery(recoveryId: string) {
            return completion.completePromotionRecovery(recoveryId);
        },

        async completeCleanupRecovery(recoveryId: string) {
            return completion.completeCleanupRecovery(recoveryId);
        },

        async cancelPromotionRecovery(recoveryId: string) {
            return completion.cancelPromotionRecovery(recoveryId);
        },

        async resumeRecoveries(
            protectedRecoveryIds: ReadonlySet<string> = new Set(),
            getCommitDisposition: (
                proof: DurableAssetCommitProof
            ) => DurableAssetCommitDisposition | Promise<DurableAssetCommitDisposition> = () => 'unknown',
            protectDefaultReleaseClaims = false,
            fence?: DurableAssetRecoveryFence
        ) {
            return completion.resumeRecoveries(
                protectedRecoveryIds,
                getCommitDisposition,
                protectDefaultReleaseClaims,
                fence
            );
        },
    };
}
