import { crdtPersistenceQueueCoordinator } from './crdtPersistenceQueueCoordinator';

/** The branch this tab holds the root for, as its own persistence queue tracks it. */
export function heldRootLineage(): string {
    return crdtPersistenceQueueCoordinator.heldRootLineage();
}
