import { crdtPersistenceQueueCoordinator } from './crdtPersistenceQueueCoordinator';

/** Whether this tab is saving its root to a detached branch instead of durable `root`. */
export function isDetachedFromDurableRoot(): boolean {
    return crdtPersistenceQueueCoordinator.isDetachedFromDurableRoot();
}
