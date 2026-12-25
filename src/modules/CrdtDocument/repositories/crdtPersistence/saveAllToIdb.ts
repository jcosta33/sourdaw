import { DOC_PREFIX_ROOT, type DocumentBundle } from '../../models/CrdtDocumentTypes';
import { getPersistedBaseDocId, type UnreadableStoredDocument } from '../../models/UnreadableStoredDocument';

import { advancePersistenceAuthority } from './advancePersistenceAuthority';
import { arePersistenceAuthoritiesEqual } from './arePersistenceAuthoritiesEqual';
import { bindTransactionAbortSignal } from './bindTransactionAbortSignal';
import { decodePersistenceAuthority } from './decodePersistenceAuthority';
import { decodePersistenceRecords } from './decodePersistenceRecords';
import { encodePersistenceAuthority } from './encodePersistenceAuthority';
import { STORE_NAME, openDatabase } from './helpers';
import { PERSISTENCE_AUTHORITY_KEY, type CrdtPersistenceAuthority } from './persistenceAuthorityModel';
import { toPersistenceBytes } from './toPersistenceBytes';

export type SaveAllToIdbOptions = {
    expectedAuthority?: CrdtPersistenceAuthority;
    nextEpoch?: string;
    nextRootLineage?: string;
    preservedRecords?: ReadonlyMap<string, unknown>;
    signal?: AbortSignal;
};

export type SaveAllToIdbResult =
    | {
          status: 'committed';
          authority: CrdtPersistenceAuthority;
      }
    | {
          status: 'conflict';
          authority: CrdtPersistenceAuthority;
          bundle: DocumentBundle;
          unreadableRecords?: ReadonlyMap<string, unknown>;
          unreadableDocuments?: readonly UnreadableStoredDocument[];
      };

function writePreservedRecords(
    store: IDBObjectStore,
    preservedRecords: ReadonlyMap<string, unknown> | undefined,
    writtenBaseDocIds: ReadonlySet<string>
): void {
    if (!preservedRecords) {
        return;
    }
    for (const [key, value] of preservedRecords) {
        if (key === PERSISTENCE_AUTHORITY_KEY) {
            continue;
        }
        const baseDocId = getPersistedBaseDocId(key);
        if (baseDocId === DOC_PREFIX_ROOT || writtenBaseDocIds.has(baseDocId)) {
            continue;
        }
        store.put(toPersistenceBytes(value) ?? value, key);
    }
}

function decodeConflictResult(
    result: Extract<SaveAllToIdbResult, { status: 'conflict' }>,
    keys: readonly IDBValidKey[],
    values: readonly unknown[]
): SaveAllToIdbResult {
    const decoded = decodePersistenceRecords(keys, values);
    if (decoded.unreadableRecords.size > 0) {
        return {
            ...result,
            bundle: decoded.bundle,
            unreadableRecords: decoded.unreadableRecords,
            unreadableDocuments: decoded.unreadableDocuments,
        };
    }
    return { ...result, bundle: decoded.bundle };
}

/**
 * Replace all persisted documents with a compare-and-swap guarded snapshot.
 * The authority read, stale check, clear, puts, and revision advance share one
 * IDB transaction, so a stale realm can only receive a conflict snapshot.
 */
export async function saveAllToIdb(
    bundle: DocumentBundle,
    options: SaveAllToIdbOptions = {}
): Promise<SaveAllToIdbResult> {
    const database = await openDatabase();
    if (!database) {
        throw new Error('CRDT persistence is unavailable');
    }

    return new Promise((resolve, reject) => {
        const tx = database.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        const authorityRequest = store.get(PERSISTENCE_AUTHORITY_KEY);
        let transactionResult: SaveAllToIdbResult | null = null;
        let conflictKeysRequest: IDBRequest<IDBValidKey[]> | null = null;
        let conflictValuesRequest: IDBRequest<unknown[]> | null = null;
        let detachAbortSignal: (() => void) | null = null;

        authorityRequest.onsuccess = () => {
            const current = decodePersistenceAuthority(authorityRequest.result);
            const expected = options.expectedAuthority;

            if (expected && !arePersistenceAuthoritiesEqual(expected, current)) {
                conflictKeysRequest = store.getAllKeys();
                conflictValuesRequest = store.getAll();
                transactionResult = {
                    status: 'conflict',
                    authority: current,
                    bundle: new Map(),
                };
                return;
            }

            const nextEpoch = options.nextEpoch ?? current.epoch;
            const nextAuthority = advancePersistenceAuthority(
                current,
                nextEpoch,
                options.nextRootLineage ?? current.rootLineage
            );
            store.clear();
            const writtenBaseDocIds = new Set<string>();
            for (const [id, bytes] of bundle) {
                store.put(new Uint8Array(bytes), id);
                writtenBaseDocIds.add(getPersistedBaseDocId(id));
            }
            if (nextEpoch === current.epoch) {
                writePreservedRecords(store, options.preservedRecords, writtenBaseDocIds);
            }
            store.put(encodePersistenceAuthority(nextAuthority), PERSISTENCE_AUTHORITY_KEY);
            transactionResult = {
                status: 'committed',
                authority: nextAuthority,
            };
        };

        tx.oncomplete = () => {
            detachAbortSignal?.();
            try {
                if (transactionResult?.status === 'conflict' && conflictKeysRequest && conflictValuesRequest) {
                    transactionResult = decodeConflictResult(
                        transactionResult,
                        conflictKeysRequest.result,
                        conflictValuesRequest.result
                    );
                }
                if (!transactionResult) {
                    reject(new Error('IDB transaction completed without a persistence result'));
                    return;
                }
                resolve(transactionResult);
            } catch (error: unknown) {
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        };
        tx.onerror = () => {
            detachAbortSignal?.();
            reject(tx.error ?? new Error('IDB transaction failed'));
        };
        tx.onabort = () => {
            detachAbortSignal?.();
            reject(tx.error ?? new Error('IDB transaction aborted'));
        };
        authorityRequest.onerror = () => {
            detachAbortSignal?.();
            reject(authorityRequest.error ?? new Error('IDB authority read failed'));
        };
        detachAbortSignal = bindTransactionAbortSignal(tx, options.signal);
    });
}
