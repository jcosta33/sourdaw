import { isNewerDocumentVersionError as isNewerDocumentVersionAppError } from '../errors/NewerDocumentVersionError';

/** True when `error` came from a document or `.sdaw` container made by a newer version of Sourdaw. */
export function isNewerDocumentVersionError(error: unknown): boolean {
    return isNewerDocumentVersionAppError(error);
}
