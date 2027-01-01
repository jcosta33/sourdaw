import { type DocId, type DocumentBundle } from '../models/CrdtDocumentTypes';
import {
    getPersistedBaseDocId,
    type UnreadableStoredDocument,
    type UnreadableStoredRecordMap,
} from '../models/UnreadableStoredDocument';
import { type CrdtPersistenceSnapshot } from '../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import { type CrdtPersistenceAuthority } from '../repositories/crdtPersistence/persistenceAuthorityModel';
import { type SaveAllToIdbOptions } from '../repositories/crdtPersistence/saveAllToIdb';

import { mergeUnreadableStoredData } from './mergeUnreadableStoredData';

export type StoredProject = {
    bundle: DocumentBundle;
    authority: CrdtPersistenceAuthority;
    unreadableRecords: UnreadableStoredRecordMap;
    unreadableDocuments: readonly UnreadableStoredDocument[];
};

function buildSnapshot({
    authority,
    bundle,
    unreadableRecords,
    unreadableDocuments,
}: {
    authority: CrdtPersistenceAuthority;
    bundle: DocumentBundle;
    unreadableRecords?: ReadonlyMap<string, unknown>;
    unreadableDocuments?: readonly UnreadableStoredDocument[];
}): CrdtPersistenceSnapshot {
    if (unreadableRecords && unreadableRecords.size > 0) {
        const docs = unreadableDocuments ? [...unreadableDocuments] : [];
        return {
            authority,
            bundle,
            unreadableRecords: new Map(unreadableRecords),
            unreadableDocuments: docs,
        };
    }
    return { authority, bundle };
}

function fromSnapshot(snapshot: {
    authority: CrdtPersistenceAuthority;
    bundle: DocumentBundle;
    unreadableRecords?: ReadonlyMap<string, unknown>;
    unreadableDocuments?: readonly UnreadableStoredDocument[];
}): StoredProject {
    const records = snapshot.unreadableRecords ? new Map(snapshot.unreadableRecords) : new Map<string, unknown>();
    const documents = snapshot.unreadableDocuments ? [...snapshot.unreadableDocuments] : [];
    return {
        authority: snapshot.authority,
        bundle: snapshot.bundle,
        unreadableRecords: records,
        unreadableDocuments: documents,
    };
}

function isolateDocIdsFromBundle(
    stored: StoredProject,
    docIds: readonly DocId[]
): {
    bundle: DocumentBundle;
    unreadableRecords: UnreadableStoredRecordMap;
    unreadableDocuments: readonly UnreadableStoredDocument[];
} {
    if (docIds.length === 0) {
        return {
            bundle: stored.bundle,
            unreadableRecords: stored.unreadableRecords,
            unreadableDocuments: stored.unreadableDocuments,
        };
    }

    const unreadableSet = new Set(docIds);
    const nextBundle: DocumentBundle = new Map();
    const movedRecords: UnreadableStoredRecordMap = new Map();
    const keysByDoc = new Map<DocId, string[]>();

    for (const [key, bytes] of stored.bundle) {
        const baseDocId = getPersistedBaseDocId(key);
        if (!unreadableSet.has(baseDocId)) {
            nextBundle.set(key, bytes);
            continue;
        }
        movedRecords.set(key, new Uint8Array(bytes));
        const existing = keysByDoc.get(baseDocId);
        if (existing) {
            existing.push(key);
        } else {
            keysByDoc.set(baseDocId, [key]);
        }
    }

    const movedDocuments: UnreadableStoredDocument[] = [];
    for (const [docId, keys] of keysByDoc) {
        const hasBase = keys.includes(docId);
        movedDocuments.push({
            docId,
            keys: [...keys].sort(),
            reason: hasBase ? 'corrupt-document' : 'orphan-incremental',
        });
    }

    const merged = mergeUnreadableStoredData(
        { unreadableRecords: stored.unreadableRecords, unreadableDocuments: stored.unreadableDocuments },
        { unreadableRecords: movedRecords, unreadableDocuments: movedDocuments }
    );

    return {
        bundle: nextBundle,
        unreadableRecords: merged.unreadableRecords,
        unreadableDocuments: merged.unreadableDocuments,
    };
}

function preservedRecordsOption(
    unreadableRecords?: ReadonlyMap<string, unknown>
): Pick<SaveAllToIdbOptions, 'preservedRecords'> {
    return unreadableRecords && unreadableRecords.size > 0 ? { preservedRecords: unreadableRecords } : {};
}

export const storedProjectSnapshot = Object.freeze({
    buildSnapshot,
    fromSnapshot,
    isolateDocIdsFromBundle,
    preservedRecordsOption,
});
