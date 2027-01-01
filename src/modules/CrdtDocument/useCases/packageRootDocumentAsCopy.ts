import { change, load, save } from '@automerge/automerge';

import { DOC_PREFIX_ROOT } from './crdtDocumentTypes';
import { encodeSdawFile } from './sdawFileFormat/encodeSdawFile';

type BackupCopyIdentity = {
    projectId: string;
    name: string;
    createdAt: number;
    updatedAt: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Rewrite one saved root document's project identity so a backup opens as an
 * independent copy without mutating the original project's metadata or slots.
 */
export function packageRootDocumentAsCopy(
    bytes: Uint8Array,
    identity: BackupCopyIdentity
): { projectMeta: Record<string, unknown>; sdaw: Uint8Array } {
    if (bytes.byteLength === 0) {
        throw new Error('Backup root document is empty');
    }

    const loaded: unknown = load(bytes);
    if (!isRecord(loaded)) {
        throw new Error('Backup root document must be a plain object');
    }

    const updated = change(loaded, 'Open backup as copy', (draft) => {
        if (isRecord(draft.projectMeta)) {
            draft.projectMeta.projectId = identity.projectId;
            draft.projectMeta.name = identity.name;
            draft.projectMeta.createdAt = identity.createdAt;
            draft.projectMeta.updatedAt = identity.updatedAt;
            return;
        }
        draft.projectMeta = {
            projectId: identity.projectId,
            name: identity.name,
            createdAt: identity.createdAt,
            updatedAt: identity.updatedAt,
        };
    });

    const projectMeta = isRecord(updated.projectMeta) ? Object.fromEntries(Object.entries(updated.projectMeta)) : {};
    const nextBytes = save(updated);
    return {
        projectMeta,
        sdaw: encodeSdawFile(new Map([[DOC_PREFIX_ROOT, nextBytes]])),
    };
}
