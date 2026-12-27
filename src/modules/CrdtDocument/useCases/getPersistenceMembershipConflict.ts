import {
    createCrdtPersistenceMembershipConflictError,
    type CrdtPersistenceMembershipConflictError,
} from '../errors/CrdtPersistenceMembershipConflictError';
import { type DocId, type DocumentBundle } from '../models/CrdtDocumentTypes';

import { getDurableDocumentIds } from './getDurableDocumentIds';
import { getSortedDocumentIds } from './getSortedDocumentIds';

export function getPersistenceMembershipConflict(
    localDocumentIds: Iterable<DocId>,
    durableBundle: DocumentBundle
): CrdtPersistenceMembershipConflictError | null {
    const localIds = getSortedDocumentIds(localDocumentIds);
    const durableIds = getDurableDocumentIds(durableBundle);
    if (localIds.length === durableIds.length && localIds.every((id, index) => id === durableIds[index])) {
        return null;
    }

    return createCrdtPersistenceMembershipConflictError({
        localDocumentIds: localIds,
        durableDocumentIds: durableIds,
    });
}
