import { capturePendingAutomergeStorageDurableWrites } from '#/infra/store/storage/createAutomergeStorage';

import { DOC_PREFIX_ROOT } from './crdtDocumentTypes';

/**
 * A read-only witness for project-document writes that have not yet reached
 * the durable document. Transient project flags do not contribute.
 */
export function capturePendingProjectWriteWitness(): string {
    return capturePendingAutomergeStorageDurableWrites(DOC_PREFIX_ROOT);
}
