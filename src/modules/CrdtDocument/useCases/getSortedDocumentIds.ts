import { type DocId } from '../models/CrdtDocumentTypes';

export function getSortedDocumentIds(documentIds: Iterable<DocId>): DocId[] {
    return Array.from(documentIds).sort();
}
