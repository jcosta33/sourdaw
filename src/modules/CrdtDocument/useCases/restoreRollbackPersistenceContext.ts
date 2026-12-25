import { crdtPersistenceQueueCoordinator, type RollbackPersistenceContext } from './crdtPersistenceQueueCoordinator';

/** Restore the pre-transition persistence queue lineage context when rollback cannot reload persistence. */
export function restoreRollbackPersistenceContext(
    context: RollbackPersistenceContext,
    expectedGeneration?: number
): void {
    crdtPersistenceQueueCoordinator.restoreRollbackPersistenceContext(context, expectedGeneration);
}
