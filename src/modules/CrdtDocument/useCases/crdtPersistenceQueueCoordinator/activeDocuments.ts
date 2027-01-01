import { type DocId } from '../../models/CrdtDocumentTypes';
import { automergeRepository } from '../../repositories/automergeRepository';
import { getSortedDocumentIds } from '../getSortedDocumentIds';
import { unreadableQueueState } from '../unreadableQueueState';

import { persistenceState } from './state';

function getActiveDocIds(): DocId[] {
    return getSortedDocumentIds(automergeRepository.getDocIds());
}

function hasPersistedDocumentShapeChanged(activeDocIds: DocId[]): boolean {
    if (
        activeDocIds.length !== persistenceState.persistedBaseDocIds.size ||
        activeDocIds.some((id) => !persistenceState.persistedBaseDocIds.has(id))
    ) {
        return true;
    }
    return unreadableQueueState.hasKeyDrift(persistenceState);
}

export const queueActiveDocuments = Object.freeze({
    getActiveDocIds,
    hasPersistedDocumentShapeChanged,
});
