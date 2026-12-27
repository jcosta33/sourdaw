import { type PromotionRecoveryRecord } from './durableAssetIndexedDb';
import { createDurableAssetRecoveryComparison } from './durableAssetRecoveryComparison';
import { createDurableAssetRecoveryFenceGuard } from './durableAssetRecoveryFence';
import { type DurableAssetPromotionRecoveryRecords } from './durableAssetPromotionRecoveryRecords';
import {
    type DurableAssetCommitDisposition,
    type DurableAssetCommitProof,
    type DurableAssetFailure,
    type DurableAssetRecoveryFence,
    type PromoteStagedAssetResult,
    type ReleaseStagedAssetsResult,
    type ReopenDurableAssetResult,
    type StagedAssetBinding,
} from './durableAssetRepositoryContract';

type RecoveryCompletionDependencies = {
    records: DurableAssetPromotionRecoveryRecords;
    promoteStagedAsset: (
        leaseId: string,
        expectedHash: string,
        fence?: DurableAssetRecoveryFence
    ) => Promise<PromoteStagedAssetResult>;
    reopenDurableAsset: (hash: string) => Promise<ReopenDurableAssetResult>;
    releaseStagedAssets: (
        bindings: readonly StagedAssetBinding[],
        cleanupRecoveryId?: string,
        fence?: DurableAssetRecoveryFence
    ) => Promise<ReleaseStagedAssetsResult>;
};

/** Own completion, cancellation, and restart orchestration for durable promotion recoveries. */
export function createDurableAssetPromotionRecoveryCompletion(
    ownerId: string,
    dependencies: RecoveryCompletionDependencies
) {
    const { records, promoteStagedAsset, reopenDurableAsset, releaseStagedAssets } = dependencies;
    const { getPromotionState, getRecoveryDisposition } = createDurableAssetRecoveryComparison();

    async function completeRecord(record: PromotionRecoveryRecord, fence?: DurableAssetRecoveryFence) {
        const recovery = createDurableAssetRecoveryFenceGuard(fence);
        if (!recovery.isCurrent()) {
            return { status: 'failed' as const, reason: 'owner-handoff-conflict' as const };
        }
        if (getRecoveryDisposition(record) === 'release') {
            const released = await releaseStagedAssets(record.bindings, record.recoveryId, fence);
            if (released.status === 'failed') {
                return released;
            }
            return {
                status: 'completed' as const,
                disposition: 'release' as const,
                recoveryId: record.recoveryId,
                releasedHashes: [...new Set(released.releases.map((release) => release.hash))],
            };
        }
        const promotedHashes = new Set<string>();
        for (const binding of record.bindings) {
            if (!recovery.isCurrent()) {
                return { status: 'failed' as const, reason: 'owner-handoff-conflict' as const };
            }
            const promoted = await promoteStagedAsset(binding.leaseId, binding.expectedHash, fence);
            if (promoted.status === 'failed') {
                if (promoted.reason !== 'unknown-lease') {
                    return promoted;
                }
                const reopened = await reopenDurableAsset(binding.expectedHash);
                if (reopened.status === 'failed') {
                    return promoted;
                }
            }
            promotedHashes.add(binding.expectedHash);
        }
        const deletionFailure = await records.deleteRecovery(record.recoveryId, fence);
        if (deletionFailure) {
            return deletionFailure;
        }
        return {
            status: 'completed' as const,
            disposition: 'promote' as const,
            recoveryId: record.recoveryId,
            promotedHashes: [...promotedHashes],
        };
    }

    async function completePromotionRecovery(recoveryId: string) {
        const recovery = await records.readRecovery(recoveryId);
        if (recovery === null) {
            return { status: 'missing' as const, recoveryId, promotedHashes: [] };
        }
        if ('status' in recovery) {
            return recovery;
        }
        if (getRecoveryDisposition(recovery) !== 'promote') {
            return { status: 'failed' as const, reason: 'owner-handoff-conflict' as const };
        }
        if (getPromotionState(recovery) !== 'committed') {
            return { status: 'failed' as const, reason: 'lease-terminal-conflict' as const };
        }
        const completed = await completeRecord(recovery);
        if (completed.status === 'failed') {
            return completed;
        }
        if (completed.disposition !== 'promote') {
            return { status: 'failed' as const, reason: 'corrupt-record' as const };
        }
        return { status: 'completed' as const, recoveryId, promotedHashes: completed.promotedHashes };
    }

    async function completeCleanupRecovery(recoveryId: string) {
        const recovery = await records.readRecovery(recoveryId);
        if (recovery === null) {
            return { status: 'missing' as const, recoveryId, releasedHashes: [] };
        }
        if ('status' in recovery) {
            return recovery;
        }
        if (getRecoveryDisposition(recovery) !== 'release') {
            return { status: 'failed' as const, reason: 'owner-handoff-conflict' as const };
        }
        const completed = await completeRecord(recovery);
        if (completed.status === 'failed') {
            return completed;
        }
        if (completed.disposition !== 'release') {
            return { status: 'failed' as const, reason: 'corrupt-record' as const };
        }
        return { status: 'completed' as const, recoveryId, releasedHashes: completed.releasedHashes };
    }

    async function cancelPromotionRecovery(recoveryId: string) {
        const recovery = await records.readRecovery(recoveryId);
        if (recovery === null) {
            return { status: 'missing' as const, recoveryId };
        }
        if ('status' in recovery) {
            return recovery;
        }
        if (getRecoveryDisposition(recovery) !== 'promote') {
            return { status: 'failed' as const, reason: 'owner-handoff-conflict' as const };
        }
        if (getPromotionState(recovery) === 'committed') {
            return { status: 'failed' as const, reason: 'lease-terminal-conflict' as const };
        }
        const deletionFailure = await records.deleteRecovery(recoveryId);
        return deletionFailure ?? { status: 'cancelled' as const, recoveryId };
    }

    async function resolveExecutableRecovery(
        recovery: PromotionRecoveryRecord,
        getCommitDisposition: (
            proof: DurableAssetCommitProof
        ) => DurableAssetCommitDisposition | Promise<DurableAssetCommitDisposition>,
        fence?: DurableAssetRecoveryFence
    ): Promise<PromotionRecoveryRecord | DurableAssetFailure | null> {
        if (getRecoveryDisposition(recovery) !== 'promote' || getPromotionState(recovery) === 'committed') {
            return recovery;
        }
        let commitDisposition: DurableAssetCommitDisposition = 'unknown';
        if (recovery.commitProof) {
            commitDisposition = await getCommitDisposition(recovery.commitProof);
        }
        if (commitDisposition === 'unknown') {
            return null;
        }
        if (commitDisposition !== 'terminal-noncommit') {
            return recovery;
        }
        const cleanup = await records.transitionPreparedPromotionToCleanup(recovery, fence);
        if ('status' in cleanup) {
            return cleanup;
        }
        return cleanup;
    }

    function isProtectedFromResume(
        recovery: PromotionRecoveryRecord,
        protectedRecoveryIds: ReadonlySet<string>,
        protectDefaultReleaseClaims: boolean
    ): boolean {
        if (protectedRecoveryIds.has(recovery.recoveryId)) {
            return true;
        }
        return protectDefaultReleaseClaims && recovery.recoveryKind === 'default-release';
    }

    async function resumeRecoveries(
        protectedRecoveryIds: ReadonlySet<string> = new Set(),
        getCommitDisposition: (
            proof: DurableAssetCommitProof
        ) => DurableAssetCommitDisposition | Promise<DurableAssetCommitDisposition> = () => 'unknown',
        protectDefaultReleaseClaims = false,
        fence?: DurableAssetRecoveryFence
    ) {
        const recoveryFence = createDurableAssetRecoveryFenceGuard(fence);
        const recoveries = await records.readOwnedRecoveries();
        if ('status' in recoveries) {
            return recoveries;
        }
        const promotedHashes = new Set<string>();
        for (const recovery of recoveries) {
            if (!recoveryFence.isCurrent()) {
                return { status: 'cancelled' as const, ownerId };
            }
            if (isProtectedFromResume(recovery, protectedRecoveryIds, protectDefaultReleaseClaims)) {
                continue;
            }
            const executableRecovery = await resolveExecutableRecovery(recovery, getCommitDisposition, fence);
            if (executableRecovery === null) {
                continue;
            }
            if ('status' in executableRecovery) {
                return executableRecovery;
            }
            const completed = await completeRecord(executableRecovery, fence);
            if (!recoveryFence.isCurrent()) {
                return { status: 'cancelled' as const, ownerId };
            }
            if (completed.status === 'failed') {
                return completed;
            }
            if (completed.disposition === 'promote') {
                for (const hash of completed.promotedHashes) {
                    promotedHashes.add(hash);
                }
            }
        }
        return {
            status: 'resumed' as const,
            ownerId,
            recoveryCount: recoveries.length,
            promotedHashes: [...promotedHashes],
        };
    }

    return {
        cancelPromotionRecovery,
        completeCleanupRecovery,
        completePromotionRecovery,
        resumeRecoveries,
    };
}
