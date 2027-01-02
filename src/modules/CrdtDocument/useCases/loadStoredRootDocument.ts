import { type Doc, load } from '@automerge/automerge';

import { DOC_PREFIX_ROOT } from '../models/CrdtDocumentTypes';
import { compareIncrementalKeys } from '../repositories/crdtPersistence/compareIncrementalKeys';
import { concatPersistenceBytes } from '../repositories/crdtPersistence/concatPersistenceBytes';
import { loadPersistenceSnapshotFromIdb } from '../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';

export type StoredRootDocumentResult =
    | { status: 'no-stored-project' }
    | { status: 'different-project' }
    | { status: 'too-new'; version: number }
    | { status: 'ok'; doc: Doc<Record<string, unknown>> };

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readCombinedStoredRootBytes(bundle: ReadonlyMap<string, Uint8Array>): Uint8Array | null {
    const rootBytes = bundle.get(DOC_PREFIX_ROOT);
    if (!rootBytes) {
        return null;
    }
    const incrementalPrefix = `${DOC_PREFIX_ROOT}:incremental:`;
    const incrementalKeys: string[] = [];
    for (const key of bundle.keys()) {
        if (key.startsWith(incrementalPrefix)) {
            incrementalKeys.push(key);
        }
    }
    incrementalKeys.sort(compareIncrementalKeys);
    const incrementalChunks: Uint8Array[] = [];
    for (const key of incrementalKeys) {
        const chunk = bundle.get(key);
        if (chunk) {
            incrementalChunks.push(chunk);
        }
    }
    return concatPersistenceBytes(rootBytes, incrementalChunks);
}

function readProjectId(doc: unknown): string | null {
    if (!isRecord(doc) || !isRecord(doc.projectMeta)) {
        return null;
    }
    return typeof doc.projectMeta.projectId === 'string' ? doc.projectMeta.projectId : null;
}

/**
 * Load and validate the stored browser root CRDT document for `projectId` from IndexedDB without mutating state.
 */
export async function loadStoredRootDocument(
    projectId: string,
    maxSupportedDocumentVersion: number | undefined
): Promise<StoredRootDocumentResult> {
    const snapshot = await loadPersistenceSnapshotFromIdb();
    if (snapshot === null || snapshot.bundle === null || !snapshot.bundle.has(DOC_PREFIX_ROOT)) {
        return { status: 'no-stored-project' };
    }
    const combinedBytes = readCombinedStoredRootBytes(snapshot.bundle);
    if (!combinedBytes) {
        return { status: 'no-stored-project' };
    }

    let storedRoot: Doc<Record<string, unknown>>;
    try {
        storedRoot = load<Record<string, unknown>>(combinedBytes);
    } catch {
        return { status: 'no-stored-project' };
    }

    const storedProjectId = readProjectId(storedRoot);
    if (storedProjectId !== null && storedProjectId !== projectId) {
        return { status: 'different-project' };
    }

    if (
        maxSupportedDocumentVersion !== undefined &&
        isRecord(storedRoot) &&
        typeof storedRoot.version === 'number' &&
        Number.isInteger(storedRoot.version) &&
        storedRoot.version > maxSupportedDocumentVersion
    ) {
        return { status: 'too-new', version: storedRoot.version };
    }

    if (storedProjectId !== projectId) {
        return { status: 'different-project' };
    }

    return { status: 'ok', doc: storedRoot };
}
