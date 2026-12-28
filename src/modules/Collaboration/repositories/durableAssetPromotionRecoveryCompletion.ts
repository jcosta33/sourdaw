import { type PromotionRecoveryRecord } from './durableAssetIndexedDb';
import { type DurableAssetPromotionRecoveryRecords } from './durableAssetPromotionRecoveryRecords';
import { createDurableAssetRecoveryComparison } from './durableAssetRecoveryComparison';
import { createDurableAssetRecoveryFenceGuard } from './durableAssetRecoveryFence';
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

type CommitDispositionResolver = (
    proof: DurableAssetCommitProof
) => DurableAssetCommitDisposition | Promise<DurableAssetCommitDisposition>;

type ResumeOptions = {
    protectedRecoveryIds: ReadonlySet<string>;
    getCommitDisposition: CommitDispositionResolver;
    protectDefaultReleaseClaims: boolean;
    fence?: DurableAssetRecoveryFence;
};

type RecoveryResumeContext = {
    dependencies: RecoveryCompletionDependencies;
    fenceGuard: ReturnType<typeof createDurableAssetRecoveryFenceGuard>;
    options: ResumeOptions;
};

type ResumeStepResult =
    | { status: 'skipped' }
    | { status: 'cancelled' }
    | { status: 'failed'; failure: DurableAssetFailure }
    | { status: 'completed'; promotedHashes: string[] };

const { getPromotionState, getRecoveryDisposition } = createDurableAssetRecoveryComparison();

async function completeRecord(
    dependencies: RecoveryCompletionDependencies,
    record: PromotionRecoveryRecord,
    fence?: DurableAssetRecoveryFence
) {
    const { records, promoteStagedAsset, reopenDurableAsset, releaseStagedAssets } = dependencies;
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

async function completePromotionRecovery(dependencies: RecoveryCompletionDependencies, recoveryId: string) {
    const recovery = await dependencies.records.readRecovery(recoveryId);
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
    const completed = await completeRecord(dependencies, recovery);
    if (completed.status === 'failed') {
        return completed;
    }
    if (completed.disposition !== 'promote') {
        return { status: 'failed' as const, reason: 'corrupt-record' as const };
    }
    return { status: 'completed' as const, recoveryId, promotedHashes: completed.promotedHashes };
}

async function completeCleanupRecovery(dependencies: RecoveryCompletionDependencies, recoveryId: string) {
    const recovery = await dependencies.records.readRecovery(recoveryId);
    if (recovery === null) {
        return { status: 'missing' as const, recoveryId, releasedHashes: [] };
    }
    if ('status' in recovery) {
        return recovery;
    }
    if (getRecoveryDisposition(recovery) !== 'release') {
        return { status: 'failed' as const, reason: 'owner-handoff-conflict' as const };
    }
    const completed = await completeRecord(dependencies, recovery);
    if (completed.status === 'failed') {
        return completed;
    }
    if (completed.disposition !== 'release') {
        return { status: 'failed' as const, reason: 'corrupt-record' as const };
    }
    return { status: 'completed' as const, recoveryId, releasedHashes: completed.releasedHashes };
}

async function cancelPromotionRecovery(dependencies: RecoveryCompletionDependencies, recoveryId: string) {
    const recovery = await dependencies.records.readRecovery(recoveryId);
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
    const deletionFailure = await dependencies.records.deleteRecovery(recoveryId);
    return deletionFailure ?? { status: 'cancelled' as const, recoveryId };
}

async function resolveExecutableRecovery(
    dependencies: RecoveryCompletionDependencies,
    recovery: PromotionRecoveryRecord,
    getCommitDisposition: CommitDispositionResolver,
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
    const cleanup = await dependencies.records.transitionPreparedPromotionToCleanup(recovery, fence);
    if ('status' in cleanup) {
        return cleanup;
    }
    return cleanup;
}

function isProtectedFromResume(recovery: PromotionRecoveryRecord, options: ResumeOptions): boolean {
    if (options.protectedRecoveryIds.has(recovery.recoveryId)) {
        return true;
    }
    return options.protectDefaultReleaseClaims && recovery.recoveryKind === 'default-release';
}

async function resumeRecovery(
    context: RecoveryResumeContext,
    recovery: PromotionRecoveryRecord
): Promise<ResumeStepResult> {
    if (!context.fenceGuard.isCurrent()) {
        return { status: 'cancelled' };
    }
    if (isProtectedFromResume(recovery, context.options)) {
        return { status: 'skipped' };
    }
    const executableRecovery = await resolveExecutableRecovery(
        context.dependencies,
        recovery,
        context.options.getCommitDisposition,
        context.options.fence
    );
    if (executableRecovery === null) {
        return { status: 'skipped' };
    }
    if ('status' in executableRecovery) {
        return { status: 'failed', failure: executableRecovery };
    }
    const completed = await completeRecord(context.dependencies, executableRecovery, context.options.fence);
    if (!context.fenceGuard.isCurrent()) {
        return { status: 'cancelled' };
    }
    if (completed.status === 'failed') {
        return { status: 'failed', failure: completed };
    }
    if (completed.disposition === 'promote') {
        return { status: 'completed', promotedHashes: completed.promotedHashes };
    }
    return { status: 'completed', promotedHashes: [] };
}

async function resumeRecoveries(ownerId: string, dependencies: RecoveryCompletionDependencies, options: ResumeOptions) {
    const fenceGuard = createDurableAssetRecoveryFenceGuard(options.fence);
    const recoveries = await dependencies.records.readOwnedRecoveries();
    if ('status' in recoveries) {
        return recoveries;
    }
    const promotedHashes = new Set<string>();
    const context: RecoveryResumeContext = { dependencies, fenceGuard, options };
    for (const recovery of recoveries) {
        const outcome = await resumeRecovery(context, recovery);
        if (outcome.status === 'skipped') {
            continue;
        }
        if (outcome.status === 'cancelled') {
            return { status: 'cancelled' as const, ownerId };
        }
        if (outcome.status === 'failed') {
            return outcome.failure;
        }
        for (const hash of outcome.promotedHashes) {
            promotedHashes.add(hash);
        }
    }
    return {
        status: 'resumed' as const,
        ownerId,
        recoveryCount: recoveries.length,
        promotedHashes: [...promotedHashes],
    };
}

/** Own completion, cancellation, and restart orchestration for durable promotion recoveries. */
export function createDurableAssetPromotionRecoveryCompletion(
    ownerId: string,
    dependencies: RecoveryCompletionDependencies
) {
    return {
        cancelPromotionRecovery: (recoveryId: string) => cancelPromotionRecovery(dependencies, recoveryId),
        completeCleanupRecovery: (recoveryId: string) => completeCleanupRecovery(dependencies, recoveryId),
        completePromotionRecovery: (recoveryId: string) => completePromotionRecovery(dependencies, recoveryId),
        async resumeRecoveries(
            protectedRecoveryIds: ReadonlySet<string> = new Set(),
            getCommitDisposition: CommitDispositionResolver = () => 'unknown',
            protectDefaultReleaseClaims = false,
            fence?: DurableAssetRecoveryFence
        ) {
            return resumeRecoveries(ownerId, dependencies, {
                protectedRecoveryIds,
                getCommitDisposition,
                protectDefaultReleaseClaims,
                fence,
            });
        },
    };
}
