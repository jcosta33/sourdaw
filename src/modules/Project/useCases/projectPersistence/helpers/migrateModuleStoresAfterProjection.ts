import { projectLifecycleRegistry } from '../projectLifecycleRegistry';

/**
 * Run post-projection store migrations across every registered module
 * participant, in their registered order, after a CRDT load projects stores.
 */
export function migrateModuleStoresAfterProjection(): void {
    for (const participant of projectLifecycleRegistry.read('migrateModuleStoresAfterProjection')) {
        participant.migrateAfterProjection?.();
    }
}
