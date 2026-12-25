import { DOC_PREFIX_ROOT, type DocId, type DocumentBundle } from '../../models/CrdtDocumentTypes';
import {
    getPersistedBaseDocId,
    type UnreadableStoredDocument,
    type UnreadableStoredRecordMap,
} from '../../models/UnreadableStoredDocument';

import { decodePersistenceAuthority } from './decodePersistenceAuthority';
import {
    EMPTY_PERSISTENCE_AUTHORITY,
    PERSISTENCE_AUTHORITY_KEY,
    type CrdtPersistenceAuthority,
} from './persistenceAuthorityModel';
import { toPersistenceBytes } from './toPersistenceBytes';

export type DecodedPersistenceRecords = {
    readonly authority: CrdtPersistenceAuthority;
    readonly bundle: DocumentBundle;
    readonly unreadableRecords: UnreadableStoredRecordMap;
    readonly unreadableDocuments: readonly UnreadableStoredDocument[];
};

type GroupedRecordEntry = {
    readonly key: string;
    readonly index: number;
    readonly value: unknown;
};

function compareStrings(left: string, right: string): number {
    if (left < right) {
        return -1;
    }
    if (left > right) {
        return 1;
    }
    return 0;
}

function recordUnreadableGroup(
    baseDocId: DocId,
    entries: readonly GroupedRecordEntry[],
    reason: UnreadableStoredDocument['reason'],
    unreadableRecords: UnreadableStoredRecordMap,
    unreadableDocuments: UnreadableStoredDocument[]
): void {
    const keys: string[] = [];
    for (const entry of entries) {
        const clonedBytes = toPersistenceBytes(entry.value);
        unreadableRecords.set(entry.key, clonedBytes ?? entry.value);
        keys.push(entry.key);
    }
    keys.sort(compareStrings);
    unreadableDocuments.push({ docId: baseDocId, keys, reason });
}

export function decodePersistenceRecords(
    keys: readonly IDBValidKey[],
    values: readonly unknown[]
): DecodedPersistenceRecords {
    let authority = EMPTY_PERSISTENCE_AUTHORITY;
    const grouped = new Map<DocId, GroupedRecordEntry[]>();

    for (let index = 0; index < keys.length; index++) {
        const key = keys[index];
        const value = values[index];
        if (typeof key !== 'string') {
            throw new TypeError(`[CrdtPersistence] Invalid persisted key at index ${index}`);
        }
        if (key === PERSISTENCE_AUTHORITY_KEY) {
            authority = decodePersistenceAuthority(value);
            continue;
        }
        const baseDocId = getPersistedBaseDocId(key);
        const existing = grouped.get(baseDocId);
        if (existing) {
            existing.push({ key, index, value });
        } else {
            grouped.set(baseDocId, [{ key, index, value }]);
        }
    }

    const bundle: DocumentBundle = new Map();
    const unreadableRecords: UnreadableStoredRecordMap = new Map();
    const unreadableDocuments: UnreadableStoredDocument[] = [];

    for (const [baseDocId, entries] of grouped) {
        if (baseDocId === DOC_PREFIX_ROOT) {
            for (const entry of entries) {
                const bytes = toPersistenceBytes(entry.value);
                if (!bytes) {
                    throw new TypeError(`[CrdtPersistence] Invalid persisted record at index ${entry.index}`);
                }
                bundle.set(entry.key, bytes);
            }
            continue;
        }

        const decodedEntries: Array<{ key: string; bytes: Uint8Array | null }> = [];
        let hasInvalidValue = false;
        let hasBaseKey = false;
        for (const entry of entries) {
            const bytes = toPersistenceBytes(entry.value);
            if (!bytes) {
                hasInvalidValue = true;
            }
            if (entry.key === baseDocId) {
                hasBaseKey = true;
            }
            decodedEntries.push({ key: entry.key, bytes });
        }

        if (hasInvalidValue) {
            recordUnreadableGroup(baseDocId, entries, 'invalid-record-value', unreadableRecords, unreadableDocuments);
            continue;
        }

        if (!hasBaseKey) {
            recordUnreadableGroup(baseDocId, entries, 'orphan-incremental', unreadableRecords, unreadableDocuments);
            continue;
        }

        for (const entry of decodedEntries) {
            bundle.set(entry.key, entry.bytes!);
        }
    }

    unreadableDocuments.sort((left, right) => compareStrings(left.docId, right.docId));

    return { authority, bundle, unreadableRecords, unreadableDocuments };
}
