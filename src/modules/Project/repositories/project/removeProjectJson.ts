import { logger } from '#/infra/logger/appLogger';

import { storageSupport } from './storageSupport';

/**
 * Clear the active project document from the cache, from IndexedDB, and from
 * the legacy localStorage key that older builds mirrored it to.
 *
 * The cache clear is what callers depend on synchronously. Nothing reports this
 * call as a durable outcome, so a failed IndexedDB delete is logged rather than
 * thrown.
 */
export function removeProjectJson(): void {
    storageSupport.setCachedJson(null);
    try {
        window.localStorage.removeItem(storageSupport.legacyProjectStorageKey);
    } catch {
        // localStorage unavailable — nothing mirrored there to clear.
    }
    storageSupport.deleteIndexedDb(storageSupport.primaryKey).catch((error: unknown) => {
        logger.warn('[removeProjectJson] Failed to delete the active project from IndexedDB:', error);
    });
}
