import { load } from '@automerge/automerge';

import { DOC_PREFIX_ROOT } from './crdtDocumentTypes';
import { encodeSdawFile } from './sdawFileFormat/encodeSdawFile';

/**
 * Turn one saved root document into the `.sdaw` bytes `prepareExternalProjectDocument` opens,
 * beside the metadata and version that describe the project before anything is replaced.
 */
export function packageRootDocument(bytes: Uint8Array): { projectMeta: unknown; sdaw: Uint8Array; version: unknown } {
    const root = load<{ projectMeta?: unknown; version?: unknown }>(bytes);
    return {
        projectMeta: root.projectMeta,
        sdaw: encodeSdawFile(new Map([[DOC_PREFIX_ROOT, bytes]])),
        version: root.version,
    };
}
