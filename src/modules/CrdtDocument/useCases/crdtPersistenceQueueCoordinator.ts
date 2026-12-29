import './crdtPersistenceQueueCoordinator/stateMigration';

import { queueAuthority } from './crdtPersistenceQueueCoordinator/authority';
import { queueOperations } from './crdtPersistenceQueueCoordinator/operations';

export type {
    AdoptInstalledSnapshotInput,
    CrdtPersistenceBarrierOperation,
    CrdtPersistenceBarrierResult,
    CrdtPersistenceOperation,
    LoadCrdtPersistenceOperation,
} from './crdtPersistenceQueueCoordinator/types';
export type { RollbackPersistenceContext } from './reconcileCrdtPersistenceLoadState';

export const crdtPersistenceQueueCoordinator = Object.freeze({
    runBarrier: queueOperations.runBarrier,
    runOperation: queueOperations.runOperation,
    runLoad: queueOperations.runLoad,
    readDurableAuthority: queueOperations.readDurableAuthority,
    beginReplacement: queueAuthority.beginPersistenceReplacement,
    committedAuthority: queueAuthority.committedPersistenceAuthority,
    currentGeneration: queueAuthority.currentPersistenceGeneration,
    currentReplacement: queueAuthority.currentPersistenceReplacement,
    heldRootLineage: queueAuthority.heldRootLineage,
    captureRollbackPersistenceContext: queueAuthority.captureRollbackPersistenceContext,
    restoreRollbackPersistenceContext: queueAuthority.restoreRollbackPersistenceContext,
    hasPendingRootLineage: queueAuthority.hasPendingRootLineage,
    isDetachedFromDurableRoot: queueAuthority.isDetachedFromDurableRoot,
    dropPreservedUnreadableDocument: queueAuthority.dropPreservedUnreadableDocument,
});
