import { type DocId } from '../models/CrdtDocumentTypes';
import {
    getPersistedBaseDocId,
    type UnreadableStoredDocument,
    type UnreadableStoredRecordMap,
} from '../models/UnreadableStoredDocument';
import { type CrdtPersistenceSnapshot } from '../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import { unreadableStoredDocumentsStore } from '../stores/unreadableStoredDocumentsStore';

import { type CrdtPersistenceQueueState } from './crdtPersistenceQueueTypes';

function reset(state: CrdtPersistenceQueueState, clearStore = false): void {
    state.preservedUnreadableRecords = new Map();
    state.unreadableStoredDocuments = [];
    state.persistedPreservedRecordKeys = new Set();
    state.pendingDeletedUnreadableDocIds = new Set();
    if (clearStore) {
        unreadableStoredDocumentsStore.set([]);
    }
}

function ensureInitialized(state: CrdtPersistenceQueueState): void {
    if (!(state.preservedUnreadableRecords instanceof Map)) {
        state.preservedUnreadableRecords = new Map();
    }
    if (!Array.isArray(state.unreadableStoredDocuments)) {
        state.unreadableStoredDocuments = [];
    }
    if (!(state.persistedPreservedRecordKeys instanceof Set)) {
        state.persistedPreservedRecordKeys = new Set(state.preservedUnreadableRecords.keys());
    }
    if (!(state.pendingDeletedUnreadableDocIds instanceof Set)) {
        state.pendingDeletedUnreadableDocIds = new Set();
    }
}

function adoptFromSnapshot(state: CrdtPersistenceQueueState, snapshot: CrdtPersistenceSnapshot): void {
    const records: UnreadableStoredRecordMap = new Map();
    if (snapshot.unreadableRecords) {
        for (const [key, value] of snapshot.unreadableRecords) {
            records.set(key, value);
        }
    }
    const documents: UnreadableStoredDocument[] = [];
    if (snapshot.unreadableDocuments) {
        documents.push(...snapshot.unreadableDocuments);
    }
    state.preservedUnreadableRecords = records;
    state.unreadableStoredDocuments = documents;
    state.persistedPreservedRecordKeys = new Set(records.keys());
    state.pendingDeletedUnreadableDocIds = new Set();
    unreadableStoredDocumentsStore.set(documents);
}

function syncExcludingPendingDeletes(
    state: CrdtPersistenceQueueState,
    unreadableRecords: ReadonlyMap<string, unknown> | undefined,
    unreadableDocuments: readonly UnreadableStoredDocument[] | undefined
): void {
    const deleted = state.pendingDeletedUnreadableDocIds;
    const records: UnreadableStoredRecordMap = new Map();
    if (unreadableRecords) {
        for (const [key, value] of unreadableRecords) {
            if (!deleted.has(getPersistedBaseDocId(key))) {
                records.set(key, value);
            }
        }
    }
    const documents: UnreadableStoredDocument[] = [];
    if (unreadableDocuments) {
        for (const entry of unreadableDocuments) {
            if (!deleted.has(entry.docId)) {
                documents.push(entry);
            }
        }
    }
    state.preservedUnreadableRecords = records;
    state.unreadableStoredDocuments = documents;
    state.persistedPreservedRecordKeys = new Set(records.keys());
    unreadableStoredDocumentsStore.set(documents);
}

function dropDoc(state: CrdtPersistenceQueueState, docId: DocId): boolean {
    let dropped = false;
    for (const key of Array.from(state.preservedUnreadableRecords.keys())) {
        if (getPersistedBaseDocId(key) === docId) {
            state.preservedUnreadableRecords.delete(key);
            dropped = true;
        }
    }
    const nextDocuments = state.unreadableStoredDocuments.filter((entry) => entry.docId !== docId);
    const changed = dropped || nextDocuments.length !== state.unreadableStoredDocuments.length;
    if (changed) {
        state.unreadableStoredDocuments = nextDocuments;
        state.pendingDeletedUnreadableDocIds.add(docId);
        unreadableStoredDocumentsStore.set(nextDocuments);
    }
    return dropped;
}

function hasKeyDrift(state: CrdtPersistenceQueueState): boolean {
    if (state.pendingDeletedUnreadableDocIds.size > 0) {
        return true;
    }
    const preserved = state.preservedUnreadableRecords;
    const persistedKeys = state.persistedPreservedRecordKeys;
    return preserved.size !== persistedKeys.size || Array.from(preserved.keys()).some((k) => !persistedKeys.has(k));
}

export const unreadableQueueState = Object.freeze({
    reset,
    ensureInitialized,
    adoptFromSnapshot,
    syncExcludingPendingDeletes,
    dropDoc,
    hasKeyDrift,
});
