import { type PromotionRecoveryRecord } from './durableAssetIndexedDb';
import {
    type DurableAssetCommitProof,
    type DurableAssetFailure,
    type StagedAssetBinding,
} from './durableAssetRepositoryContract';

export type RecoveryDisposition = 'promote' | 'release';

type CommitProofCommand = DurableAssetCommitProof['commands'][number];

/** Compare and normalize durable staged-asset claims by exact lease identity and hash. */
export function createDurableAssetRecoveryComparison() {
    function getRecoveryDisposition(record: PromotionRecoveryRecord): RecoveryDisposition {
        return record.disposition;
    }

    function getPromotionState(record: PromotionRecoveryRecord): 'prepared' | 'committed' {
        if (record.disposition === 'promote') {
            return record.promotionState;
        }
        return 'prepared';
    }

    function normalizeBindings(bindings: readonly StagedAssetBinding[]): StagedAssetBinding[] | DurableAssetFailure {
        if (bindings.length === 0) {
            return { status: 'failed', reason: 'corrupt-record' };
        }
        const byLeaseId = new Map<string, StagedAssetBinding>();
        for (const binding of bindings) {
            if (binding.leaseId.length === 0 || binding.expectedHash.length === 0) {
                return { status: 'failed', reason: 'corrupt-record' };
            }
            const existing = byLeaseId.get(binding.leaseId);
            if (existing && existing.expectedHash !== binding.expectedHash) {
                return { status: 'failed', reason: 'lease-hash-mismatch' };
            }
            byLeaseId.set(binding.leaseId, {
                ...binding,
                leaseId: binding.leaseId,
                expectedHash: binding.expectedHash,
            });
        }
        return [...byLeaseId.values()].sort((left, right) => left.leaseId.localeCompare(right.leaseId));
    }

    function haveSameBindings(left: readonly StagedAssetBinding[], right: readonly StagedAssetBinding[]): boolean {
        const normalizedLeft = normalizeBindings(left);
        const normalizedRight = normalizeBindings(right);
        if ('status' in normalizedLeft || 'status' in normalizedRight) {
            return false;
        }
        if (normalizedLeft.length !== normalizedRight.length) {
            return false;
        }
        return normalizedLeft.every((binding, index) => {
            const candidate = normalizedRight[index];
            return (
                candidate !== undefined &&
                binding.leaseId === candidate.leaseId &&
                binding.expectedHash === candidate.expectedHash
            );
        });
    }

    function bindingsAreContained(
        subset: readonly StagedAssetBinding[],
        superset: readonly StagedAssetBinding[]
    ): boolean {
        return subset.every((binding) =>
            superset.some(
                (candidate) => candidate.leaseId === binding.leaseId && candidate.expectedHash === binding.expectedHash
            )
        );
    }

    function haveSameCommitProofCommand(left: CommitProofCommand, right: CommitProofCommand): boolean {
        return left.commandId === right.commandId && left.operation === right.operation;
    }

    function haveSameCommitProof(
        left: DurableAssetCommitProof | undefined,
        right: DurableAssetCommitProof | undefined
    ): boolean {
        if (left === undefined || right === undefined) {
            return left === right;
        }
        if (left.projectId !== right.projectId) {
            return false;
        }
        if (left.idempotencyKey !== right.idempotencyKey) {
            return false;
        }
        if (left.contentHash !== right.contentHash) {
            return false;
        }
        if (left.runId !== right.runId) {
            return false;
        }
        if (left.batchId !== right.batchId) {
            return false;
        }
        if (left.baseRevision !== right.baseRevision) {
            return false;
        }
        if (left.commands.length !== right.commands.length) {
            return false;
        }
        return left.commands.every((command, index) => {
            const candidate = right.commands[index];
            return candidate !== undefined && haveSameCommitProofCommand(command, candidate);
        });
    }

    return {
        bindingsAreContained,
        getPromotionState,
        getRecoveryDisposition,
        haveSameBindings,
        haveSameCommitProof,
        normalizeBindings,
    };
}
