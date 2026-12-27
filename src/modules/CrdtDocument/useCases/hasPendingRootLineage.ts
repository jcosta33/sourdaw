import { crdtPersistenceQueueCoordinator } from './crdtPersistenceQueueCoordinator';

/** Whether this tab's root lineage has not yet been written to durable persistence. */
export function hasPendingRootLineage(): boolean {
    return crdtPersistenceQueueCoordinator.hasPendingRootLineage();
}
