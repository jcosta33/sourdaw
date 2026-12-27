import { crdtPersistenceQueueCoordinator } from './crdtPersistenceQueueCoordinator';

/** The live persistence generation counter, bumped on every load, transition, or rollback restore. */
export function currentPersistenceGeneration(): number {
    return crdtPersistenceQueueCoordinator.currentGeneration();
}
