import { automergeRepository } from '../repositories/automergeRepository';

import { DOC_PREFIX_ROOT } from './crdtDocumentTypes';

export function exportRootCrdtDocument(): Uint8Array | null {
    return automergeRepository.saveAll().get(DOC_PREFIX_ROOT) ?? null;
}
