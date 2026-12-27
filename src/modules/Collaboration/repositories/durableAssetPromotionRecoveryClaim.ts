import {
    ASSET_STORE,
    LEASE_STORE,
    PROMOTION_RECOVERY_LEASE_INDEX,
    PROMOTION_RECOVERY_SCHEMA_VERSION,
    PROMOTION_RECOVERY_STORE,
    type AssetRecord,
    type LeaseRecord,
    type PromotionRecoveryRecord,
} from './durableAssetIndexedDb';
import { createDurableAssetRecoveryComparison, type RecoveryDisposition } from './durableAssetRecoveryComparison';
import { createDurableAssetRecordAccess } from './durableAssetRecordAccess';
import {
    type DurableAssetCommitProof,
    type DurableAssetFailure,
    type StagedAssetBinding,
} from './durableAssetRepositoryContract';

const records = createDurableAssetRecordAccess();

type PromotionRecoveryClaimRecord = Extract<PromotionRecoveryRecord, { disposition: 'promote' }>;

type PreparationRequest = {
    recoveryId: string;
    bindings: readonly StagedAssetBinding[];
    disposition: RecoveryDisposition;
    allowPromotionToCleanup?: boolean;
    commitProof?: DurableAssetCommitProof;
};

type ClaimContext = {
    recoveryId: string;
    ownerId: string;
    normalized: StagedAssetBinding[];
    disposition: RecoveryDisposition;
    allowPromotionToCleanup: boolean;
    commitProof?: DurableAssetCommitProof;
};

type PreparationRecords = {
    existing: unknown;
    leaseValues: readonly unknown[];
    assetValues: readonly unknown[];
    indexedRecoveryValues: readonly unknown[];
};

type ClaimEvaluation = {
    promotionState: 'prepared' | 'committed';
    removedRecoveryIds: string[];
};

function hasExactBacklink(
    binding: StagedAssetBinding,
    lease: LeaseRecord,
    asset: AssetRecord,
    ownerId: string
): boolean {
    if (lease.state === 'staged') {
        return asset.activeLeases.some(
            (candidate) => candidate.leaseId === binding.leaseId && candidate.ownerId === ownerId
        );
    }
    return (
        asset.ownerIds.includes(ownerId) &&
        !asset.activeLeases.some((candidate) => candidate.leaseId === binding.leaseId)
    );
}

function validateBindingRecords(
    binding: StagedAssetBinding,
    leaseValue: unknown,
    assetValue: unknown,
    ownerId: string
): DurableAssetFailure | null {
    if (!records.isLeaseRecord(leaseValue) || !records.isAssetRecord(assetValue)) {
        return { status: 'failed', reason: 'corrupt-record' };
    }
    if (leaseValue.leaseId !== binding.leaseId || assetValue.hash !== binding.expectedHash) {
        return { status: 'failed', reason: 'corrupt-record' };
    }
    if (leaseValue.ownerId !== ownerId) {
        return { status: 'failed', reason: 'lease-owner-mismatch' };
    }
    if (leaseValue.hash !== binding.expectedHash) {
        return { status: 'failed', reason: 'lease-hash-mismatch' };
    }
    if (leaseValue.state === 'released') {
        return { status: 'failed', reason: 'lease-terminal-conflict' };
    }
    if (!hasExactBacklink(binding, leaseValue, assetValue, ownerId)) {
        return { status: 'failed', reason: 'corrupt-record' };
    }
    return null;
}

function recoveryIncludesBinding(recovery: PromotionRecoveryRecord, binding: StagedAssetBinding): boolean {
    return recovery.bindings.some(
        (candidate) => candidate.leaseId === binding.leaseId && candidate.expectedHash === binding.expectedHash
    );
}

function collectIndexedRecoveries(
    binding: StagedAssetBinding,
    recoveriesForLease: unknown,
    ownerId: string,
    indexedRecoveries: Map<string, PromotionRecoveryRecord>
): DurableAssetFailure | null {
    if (!Array.isArray(recoveriesForLease)) {
        return { status: 'failed', reason: 'corrupt-record' };
    }
    for (const recovery of recoveriesForLease) {
        if (
            !records.isPromotionRecoveryRecord(recovery) ||
            recovery.ownerId !== ownerId ||
            !recoveryIncludesBinding(recovery, binding)
        ) {
            return { status: 'failed', reason: 'corrupt-record' };
        }
        indexedRecoveries.set(recovery.recoveryId, recovery);
    }
    return null;
}

function validatePreparationRecords(
    context: ClaimContext,
    inputs: PreparationRecords
): Map<string, PromotionRecoveryRecord> | DurableAssetFailure {
    const indexedRecoveries = new Map<string, PromotionRecoveryRecord>();
    for (const [index, binding] of context.normalized.entries()) {
        const recordFailure = validateBindingRecords(
            binding,
            inputs.leaseValues[index],
            inputs.assetValues[index],
            context.ownerId
        );
        if (recordFailure) {
            return recordFailure;
        }
        const recoveryFailure = collectIndexedRecoveries(
            binding,
            inputs.indexedRecoveryValues[index],
            context.ownerId,
            indexedRecoveries
        );
        if (recoveryFailure) {
            return recoveryFailure;
        }
    }
    if (inputs.existing !== undefined && !records.isPromotionRecoveryRecord(inputs.existing)) {
        return { status: 'failed', reason: 'corrupt-record' };
    }
    if (records.isPromotionRecoveryRecord(inputs.existing)) {
        indexedRecoveries.set(inputs.existing.recoveryId, inputs.existing);
    }
    return indexedRecoveries;
}

async function abortPreparation(
    transaction: IDBTransaction,
    completion: Promise<void>,
    reason: DurableAssetFailure['reason']
): Promise<DurableAssetFailure> {
    transaction.abort();
    try {
        await completion;
    } catch (error) {
        void error;
    }
    return { status: 'failed', reason };
}

function buildPreparedRecoveryRecord(
    context: ClaimContext,
    promotionState: 'prepared' | 'committed',
    preparedAt: number
): PromotionRecoveryRecord {
    if (context.disposition === 'promote') {
        const record: PromotionRecoveryClaimRecord = {
            schemaVersion: PROMOTION_RECOVERY_SCHEMA_VERSION,
            recoveryId: context.recoveryId,
            ownerId: context.ownerId,
            leaseIds: context.normalized.map((binding) => binding.leaseId),
            bindings: context.normalized,
            disposition: 'promote',
            recoveryKind: 'explicit',
            promotionState,
            preparedAt,
        };
        if (context.commitProof) {
            record.commitProof = {
                ...context.commitProof,
                commands: context.commitProof.commands.map((command) => ({
                    ...command,
                    commandId: command.commandId,
                    operation: command.operation,
                })),
            };
        }
        return record;
    }
    return {
        schemaVersion: PROMOTION_RECOVERY_SCHEMA_VERSION,
        recoveryId: context.recoveryId,
        ownerId: context.ownerId,
        leaseIds: context.normalized.map((binding) => binding.leaseId),
        bindings: context.normalized,
        disposition: 'release',
        recoveryKind: 'explicit',
        preparedAt,
    };
}

/** Own durable promotion and cleanup claim compatibility and preparation. */
export function createDurableAssetPromotionRecoveryClaim(ownerId: string) {
    const {
        bindingsAreContained,
        getPromotionState,
        getRecoveryDisposition,
        haveSameBindings,
        haveSameCommitProof,
        normalizeBindings,
    } = createDurableAssetRecoveryComparison();

    function isSameClaim(recovery: PromotionRecoveryRecord, context: ClaimContext): boolean {
        if (recovery.recoveryId !== context.recoveryId) {
            return false;
        }
        if (recovery.ownerId !== context.ownerId) {
            return false;
        }
        if (getRecoveryDisposition(recovery) !== context.disposition) {
            return false;
        }
        if (!haveSameBindings(recovery.bindings, context.normalized)) {
            return false;
        }
        if (context.disposition !== 'promote') {
            return true;
        }
        return haveSameCommitProof(recovery.commitProof, context.commitProof);
    }

    function canReplaceCleanupWithPromotion(recovery: PromotionRecoveryRecord, context: ClaimContext): boolean {
        if (context.disposition !== 'promote') {
            return false;
        }
        if (getRecoveryDisposition(recovery) !== 'release') {
            return false;
        }
        if (recovery.ownerId !== context.ownerId) {
            return false;
        }
        if (haveSameBindings(recovery.bindings, context.normalized)) {
            return true;
        }
        if (recovery.recoveryKind !== 'default-release') {
            return false;
        }
        return bindingsAreContained(recovery.bindings, context.normalized);
    }

    function canReplaceDefaultCleanup(recovery: PromotionRecoveryRecord, context: ClaimContext): boolean {
        if (context.disposition !== 'release') {
            return false;
        }
        if (recovery.recoveryKind !== 'default-release') {
            return false;
        }
        if (recovery.ownerId !== context.ownerId) {
            return false;
        }
        return bindingsAreContained(recovery.bindings, context.normalized);
    }

    function canReplacePreparedPromotion(recovery: PromotionRecoveryRecord, context: ClaimContext): boolean {
        if (!context.allowPromotionToCleanup) {
            return false;
        }
        if (context.disposition !== 'release') {
            return false;
        }
        if (recovery.recoveryId !== context.recoveryId) {
            return false;
        }
        if (getRecoveryDisposition(recovery) !== 'promote') {
            return false;
        }
        if (getPromotionState(recovery) !== 'prepared') {
            return false;
        }
        if (recovery.ownerId !== context.ownerId) {
            return false;
        }
        return haveSameBindings(recovery.bindings, context.normalized);
    }

    function canReplaceClaim(recovery: PromotionRecoveryRecord, context: ClaimContext): boolean {
        if (canReplaceCleanupWithPromotion(recovery, context)) {
            return true;
        }
        if (canReplaceDefaultCleanup(recovery, context)) {
            return true;
        }
        return canReplacePreparedPromotion(recovery, context);
    }

    function evaluateClaims(
        indexedRecoveries: Map<string, PromotionRecoveryRecord>,
        context: ClaimContext
    ): ClaimEvaluation | DurableAssetFailure {
        let promotionState: 'prepared' | 'committed' = 'prepared';
        const removedRecoveryIds: string[] = [];
        for (const recovery of indexedRecoveries.values()) {
            if (isSameClaim(recovery, context)) {
                if (context.disposition === 'promote' && getPromotionState(recovery) === 'committed') {
                    promotionState = 'committed';
                }
                continue;
            }
            if (!canReplaceClaim(recovery, context)) {
                return { status: 'failed', reason: 'owner-handoff-conflict' };
            }
            if (recovery.recoveryId !== context.recoveryId) {
                removedRecoveryIds.push(recovery.recoveryId);
            }
        }
        return { promotionState, removedRecoveryIds };
    }

    async function prepareRecovery(request: PreparationRequest) {
        const { recoveryId, bindings, disposition, allowPromotionToCleanup = false, commitProof } = request;
        if (recoveryId.length === 0) {
            throw new Error('Durable asset recovery identity is required');
        }
        const normalized = normalizeBindings(bindings);
        if ('status' in normalized) {
            return normalized;
        }
        const context: ClaimContext = {
            recoveryId,
            ownerId,
            normalized,
            disposition,
            allowPromotionToCleanup,
            commitProof,
        };
        const database = await records.openDurableAssetDatabase();
        const transaction = database.transaction([ASSET_STORE, LEASE_STORE, PROMOTION_RECOVERY_STORE], 'readwrite');
        const completion = records.awaitTransaction(transaction);
        const assetStore = transaction.objectStore(ASSET_STORE);
        const leaseStore = transaction.objectStore(LEASE_STORE);
        const recoveryStore = transaction.objectStore(PROMOTION_RECOVERY_STORE);
        const values = await Promise.all([
            records.readStoredValue(recoveryStore, recoveryId),
            ...normalized.map((binding) => records.readStoredValue(leaseStore, binding.leaseId)),
            ...normalized.map((binding) => records.readStoredValue(assetStore, binding.expectedHash)),
            ...normalized.map((binding) =>
                records.readIndexedValues(recoveryStore, PROMOTION_RECOVERY_LEASE_INDEX, binding.leaseId)
            ),
        ]);
        const preparationRecords: PreparationRecords = {
            existing: values[0],
            leaseValues: values.slice(1, normalized.length + 1),
            assetValues: values.slice(normalized.length + 1, normalized.length * 2 + 1),
            indexedRecoveryValues: values.slice(normalized.length * 2 + 1),
        };
        const indexedRecoveries = validatePreparationRecords(context, preparationRecords);
        if ('status' in indexedRecoveries) {
            return abortPreparation(transaction, completion, indexedRecoveries.reason);
        }
        const evaluation = evaluateClaims(indexedRecoveries, context);
        if ('status' in evaluation) {
            return abortPreparation(transaction, completion, evaluation.reason);
        }
        for (const removedRecoveryId of evaluation.removedRecoveryIds) {
            recoveryStore.delete(removedRecoveryId);
        }
        let preparedAt: number;
        if (records.isPromotionRecoveryRecord(preparationRecords.existing)) {
            preparedAt = preparationRecords.existing.preparedAt;
        } else {
            preparedAt = Date.now();
        }
        const recoveryRecord = buildPreparedRecoveryRecord(context, evaluation.promotionState, preparedAt);
        recoveryStore.put(recoveryRecord);
        await completion;
        return { status: 'prepared' as const, recoveryId, ownerId };
    }

    return { prepareRecovery };
}
