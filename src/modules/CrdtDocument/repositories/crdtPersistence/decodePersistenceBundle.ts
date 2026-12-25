import { type DocumentBundle } from '../../models/CrdtDocumentTypes';

import { decodePersistenceRecords } from './decodePersistenceRecords';

export function decodePersistenceBundle(keys: readonly IDBValidKey[], values: readonly unknown[]): DocumentBundle {
    return decodePersistenceRecords(keys, values).bundle;
}
