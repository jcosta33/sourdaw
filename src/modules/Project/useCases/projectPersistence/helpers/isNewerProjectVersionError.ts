import { isNewerDocumentVersionError } from '#/modules/CrdtDocument/useCases';

import { isProjectVersionTooNewError } from '../../../models/ProjectVersionError';

/** True when `error` came from a project, directory, bundle, or CRDT document made with a newer version of Sourdaw. */
export function isNewerProjectVersionError(error: unknown): boolean {
    return isProjectVersionTooNewError(error) || isNewerDocumentVersionError(error);
}
