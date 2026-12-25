import { type DocId } from '../models/CrdtDocumentTypes';

import { crdtPersistenceQueueCoordinator } from './crdtPersistenceQueueCoordinator';

export function dropUnreadableStoredDocument(docId: DocId): boolean {
    return crdtPersistenceQueueCoordinator.dropPreservedUnreadableDocument(docId);
}
