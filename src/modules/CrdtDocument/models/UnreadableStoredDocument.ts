import { type DocId } from './CrdtDocumentTypes';

export type UnreadableStoredDocumentReason = 'invalid-record-value' | 'orphan-incremental' | 'corrupt-document';

export type UnreadableStoredDocument = {
    readonly docId: DocId;
    readonly keys: readonly string[];
    readonly reason: UnreadableStoredDocumentReason;
};

export type UnreadableStoredRecordMap = Map<string, unknown>;

export const INCREMENTAL_KEY_SEPARATOR = ':incremental:';

export function getPersistedBaseDocId(key: string): DocId {
    const separatorIndex = key.indexOf(INCREMENTAL_KEY_SEPARATOR);
    return separatorIndex === -1 ? key : key.slice(0, separatorIndex);
}
