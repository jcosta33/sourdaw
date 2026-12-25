import { type DocId } from '../models/CrdtDocumentTypes';
import { type UnreadableStoredDocument, type UnreadableStoredRecordMap } from '../models/UnreadableStoredDocument';
import { toPersistenceBytes } from '../repositories/crdtPersistence/toPersistenceBytes';

export type UnreadableStoredData = {
    readonly unreadableRecords: ReadonlyMap<string, unknown>;
    readonly unreadableDocuments: readonly UnreadableStoredDocument[];
};

export type MergedUnreadableStoredData = {
    readonly unreadableRecords: UnreadableStoredRecordMap;
    readonly unreadableDocuments: readonly UnreadableStoredDocument[];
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

function appendUnreadableData(
    source: UnreadableStoredData,
    records: UnreadableStoredRecordMap,
    documentsById: Map<DocId, { docId: DocId; keys: Set<string>; reason: UnreadableStoredDocument['reason'] }>
): void {
    for (const [key, value] of source.unreadableRecords) {
        records.set(key, toPersistenceBytes(value) ?? value);
    }
    for (const doc of source.unreadableDocuments) {
        const existing = documentsById.get(doc.docId);
        if (!existing) {
            documentsById.set(doc.docId, { docId: doc.docId, keys: new Set(doc.keys), reason: doc.reason });
            continue;
        }
        for (const key of doc.keys) {
            existing.keys.add(key);
        }
        existing.reason = doc.reason;
    }
}

export function mergeUnreadableStoredData(
    base: UnreadableStoredData,
    incoming: UnreadableStoredData
): MergedUnreadableStoredData {
    const unreadableRecords: UnreadableStoredRecordMap = new Map();
    const documentsById = new Map<
        DocId,
        { docId: DocId; keys: Set<string>; reason: UnreadableStoredDocument['reason'] }
    >();

    appendUnreadableData(base, unreadableRecords, documentsById);
    appendUnreadableData(incoming, unreadableRecords, documentsById);

    const unreadableDocuments: UnreadableStoredDocument[] = [...documentsById.values()]
        .map((entry) => ({
            docId: entry.docId,
            keys: [...entry.keys].sort(compareStrings),
            reason: entry.reason,
        }))
        .sort((left, right) => compareStrings(left.docId, right.docId));

    return { unreadableRecords, unreadableDocuments };
}
