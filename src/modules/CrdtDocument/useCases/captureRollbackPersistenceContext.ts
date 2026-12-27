import { crdtPersistenceQueueCoordinator, type RollbackPersistenceContext } from './crdtPersistenceQueueCoordinator';

/** Snapshot the persistence queue lineage context before a branch transition mutates it. */
export function captureRollbackPersistenceContext(): RollbackPersistenceContext {
    return crdtPersistenceQueueCoordinator.captureRollbackPersistenceContext();
}
