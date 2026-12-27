import {
    PROMOTION_RECOVERY_OWNER_INDEX,
    PROMOTION_RECOVERY_SCHEMA_VERSION,
    PROMOTION_RECOVERY_STORE,
    type PromotionRecoveryRecord,
} from './durableAssetIndexedDb';
import { createDurableAssetRecoveryComparison } from './durableAssetRecoveryComparison';
import { createDurableAssetRecordAccess } from './durableAssetRecordAccess';
import { createDurableAssetRecoveryFenceGuard } from './durableAssetRecoveryFence';
import { type DurableAssetFailure, type DurableAssetRecoveryFence } from './durableAssetRepositoryContract';

const records = createDurableAssetRecordAccess();

async function ignoreRejectedTransaction(completion: Promise<void>): Promise<void> {
    try {
        await completion;
    } catch (error) {
        // The recovery aborts this transaction deliberately; its rejection reports that abort.
        void error;
    }
}

/** Own durable recovery records' fenced reads, writes, deletes, and promotion transitions. */
export function createDurableAssetPromotionRecoveryRecords(ownerId: string) {
    const { getPromotionState, getRecoveryDisposition, haveSameBindings, haveSameCommitProof } =
        createDurableAssetRecoveryComparison();

    async function readRecovery(recoveryId: string): Promise<PromotionRecoveryRecord | DurableAssetFailure | null> {
        const database = await records.openDurableAssetDatabase();
        const transaction = database.transaction(PROMOTION_RECOVERY_STORE, 'readonly');
        const completion = records.awaitTransaction(transaction);
        const value = await records.readStoredValue(transaction.objectStore(PROMOTION_RECOVERY_STORE), recoveryId);
        await completion;
        if (value === undefined) {
            return null;
        }
        if (!records.isPromotionRecoveryRecord(value) || value.recoveryId !== recoveryId) {
            return { status: 'failed', reason: 'corrupt-record' };
        }
        if (value.ownerId !== ownerId) {
            return { status: 'failed', reason: 'lease-owner-mismatch' };
        }
        return value;
    }

    async function deleteRecovery(
        recoveryId: string,
        fence?: DurableAssetRecoveryFence
    ): Promise<DurableAssetFailure | null> {
        const recovery = createDurableAssetRecoveryFenceGuard(fence);
        const database = await records.openDurableAssetDatabase();
        const transaction = database.transaction(PROMOTION_RECOVERY_STORE, 'readwrite');
        const completion = records.awaitTransaction(transaction);
        const store = transaction.objectStore(PROMOTION_RECOVERY_STORE);
        const value = await records.readStoredValue(store, recoveryId);
        if (value !== undefined && (!records.isPromotionRecoveryRecord(value) || value.ownerId !== ownerId)) {
            transaction.abort();
            await ignoreRejectedTransaction(completion);
            return { status: 'failed', reason: 'corrupt-record' };
        }
        recovery.bind(transaction, completion);
        if (!recovery.isCurrent()) {
            recovery.abort(transaction);
            await ignoreRejectedTransaction(completion);
            return { status: 'failed', reason: 'owner-handoff-conflict' };
        }
        store.delete(recoveryId);
        try {
            await completion;
        } catch (error) {
            if (!recovery.isCurrent()) {
                return { status: 'failed', reason: 'owner-handoff-conflict' };
            }
            throw error;
        }
        return null;
    }

    function matchesPreparedPromotion(
        value: unknown,
        expected: PromotionRecoveryRecord
    ): value is PromotionRecoveryRecord {
        if (!records.isPromotionRecoveryRecord(value)) {
            return false;
        }
        if (value.ownerId !== ownerId) {
            return false;
        }
        if (getRecoveryDisposition(value) !== 'promote') {
            return false;
        }
        if (getPromotionState(value) !== 'prepared') {
            return false;
        }
        if (value.preparedAt !== expected.preparedAt) {
            return false;
        }
        if (!haveSameBindings(value.bindings, expected.bindings)) {
            return false;
        }
        return haveSameCommitProof(value.commitProof, expected.commitProof);
    }

    async function transitionPreparedPromotionToCleanup(
        expected: PromotionRecoveryRecord,
        fence?: DurableAssetRecoveryFence
    ): Promise<PromotionRecoveryRecord | DurableAssetFailure> {
        const recovery = createDurableAssetRecoveryFenceGuard(fence);
        const database = await records.openDurableAssetDatabase();
        const transaction = database.transaction(PROMOTION_RECOVERY_STORE, 'readwrite');
        const completion = records.awaitTransaction(transaction);
        const store = transaction.objectStore(PROMOTION_RECOVERY_STORE);
        const value = await records.readStoredValue(store, expected.recoveryId);
        if (!matchesPreparedPromotion(value, expected)) {
            transaction.abort();
            await ignoreRejectedTransaction(completion);
            return { status: 'failed', reason: 'owner-handoff-conflict' };
        }
        recovery.bind(transaction, completion);
        if (!recovery.isCurrent()) {
            recovery.abort(transaction);
            await ignoreRejectedTransaction(completion);
            return { status: 'failed', reason: 'owner-handoff-conflict' };
        }
        const cleanupRecord: PromotionRecoveryRecord = {
            schemaVersion: PROMOTION_RECOVERY_SCHEMA_VERSION,
            recoveryId: value.recoveryId,
            ownerId,
            leaseIds: [...value.leaseIds],
            bindings: value.bindings.map((binding) => ({
                ...binding,
                leaseId: binding.leaseId,
                expectedHash: binding.expectedHash,
            })),
            disposition: 'release',
            recoveryKind: 'explicit',
            preparedAt: value.preparedAt,
        };
        store.put(cleanupRecord);
        try {
            await completion;
        } catch (error) {
            if (!recovery.isCurrent()) {
                return { status: 'failed', reason: 'owner-handoff-conflict' };
            }
            throw error;
        }
        return cleanupRecord;
    }

    async function commitPromotionRecovery(recoveryId: string) {
        const database = await records.openDurableAssetDatabase();
        const transaction = database.transaction(PROMOTION_RECOVERY_STORE, 'readwrite');
        const completion = records.awaitTransaction(transaction);
        const store = transaction.objectStore(PROMOTION_RECOVERY_STORE);
        const value = await records.readStoredValue(store, recoveryId);
        if (value === undefined) {
            await completion;
            return { status: 'missing' as const, recoveryId };
        }
        if (!records.isPromotionRecoveryRecord(value) || value.ownerId !== ownerId || value.disposition !== 'promote') {
            transaction.abort();
            await ignoreRejectedTransaction(completion);
            return { status: 'failed' as const, reason: 'corrupt-record' as const };
        }
        store.put({ ...value, promotionState: 'committed' } satisfies PromotionRecoveryRecord);
        await completion;
        return { status: 'committed' as const, recoveryId };
    }

    async function readOwnedRecoveries(): Promise<PromotionRecoveryRecord[] | DurableAssetFailure> {
        const database = await records.openDurableAssetDatabase();
        const transaction = database.transaction(PROMOTION_RECOVERY_STORE, 'readonly');
        const completion = records.awaitTransaction(transaction);
        const values = await records.readIndexedValues(
            transaction.objectStore(PROMOTION_RECOVERY_STORE),
            PROMOTION_RECOVERY_OWNER_INDEX,
            ownerId
        );
        await completion;
        if (values.some((value) => !records.isPromotionRecoveryRecord(value))) {
            return { status: 'failed', reason: 'corrupt-record' };
        }
        return values as PromotionRecoveryRecord[];
    }

    return {
        commitPromotionRecovery,
        deleteRecovery,
        readOwnedRecoveries,
        readRecovery,
        transitionPreparedPromotionToCleanup,
    };
}

export type DurableAssetPromotionRecoveryRecords = ReturnType<typeof createDurableAssetPromotionRecoveryRecords>;
