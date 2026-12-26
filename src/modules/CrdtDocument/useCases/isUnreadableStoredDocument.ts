import { type DocId } from '../models/CrdtDocumentTypes';
import { unreadableStoredDocumentsStore } from '../stores/unreadableStoredDocumentsStore';

export function isUnreadableStoredDocument(docId: DocId): boolean {
    return (unreadableStoredDocumentsStore.value ?? []).some((entry) => entry.docId === docId);
}
