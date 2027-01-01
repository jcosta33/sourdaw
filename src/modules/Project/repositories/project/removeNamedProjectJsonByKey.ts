import { storageSupport } from './storageSupport';

/** Delete a named project record. Resolves once the transaction has committed and rejects when it aborts. */
export async function removeNamedProjectJsonByKey(key: string): Promise<void> {
    await storageSupport.deleteIndexedDb(key);
}
