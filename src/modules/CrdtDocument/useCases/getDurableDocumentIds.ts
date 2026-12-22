import { type DocId, type DocumentBundle } from '../models/CrdtDocumentTypes';

import { getSortedDocumentIds } from './getSortedDocumentIds';

export function getDurableDocumentIds(bundle: DocumentBundle): DocId[] {
    return getSortedDocumentIds([...bundle.keys()].filter((id) => !id.includes(':incremental:')));
}
