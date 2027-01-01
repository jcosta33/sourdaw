import { type Doc, type Heads, getHeads, load, save } from '@automerge/automerge';

import { createNewerDocumentVersionError } from '../errors/NewerDocumentVersionError';
import { DOC_PREFIX_ROOT } from '../models/CrdtDocumentTypes';
import { compareIncrementalKeys } from '../repositories/crdtPersistence/compareIncrementalKeys';
import { concatPersistenceBytes } from '../repositories/crdtPersistence/concatPersistenceBytes';
import { loadPersistenceSnapshotFromIdb } from '../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import { retainsActiveFrontier } from '../repositories/retainsActiveFrontier';

import { projectDocumentWithoutCommandCheckpointOrSaveWrites } from './projectDocumentWithoutCommandCheckpointOrSaveWrites';
import { decodeSdawFile } from './sdawFileFormat/decodeSdawFile';

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeJsonValue(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(normalizeJsonValue);
    }
    if (!isRecord(value)) {
        return value;
    }
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(value).toSorted()) {
        normalized[key] = normalizeJsonValue(value[key]);
    }
    return normalized;
}

function headsEqual(left: Heads, right: Heads): boolean {
    if (left.length !== right.length) {
        return false;
    }
    const sortedRight = [...right].toSorted();
    return [...left].toSorted().every((head, index) => head === sortedRight[index]);
}

function projectComparableContent(document: Doc<Record<string, unknown>>): unknown {
    const parsed: unknown = JSON.parse(JSON.stringify(document));
    if (!isRecord(parsed)) {
        return parsed;
    }
    const projected = projectDocumentWithoutCommandCheckpointOrSaveWrites(parsed);
    const { actionHistory: _actionHistory, ...withoutHistory } = projected;
    return normalizeJsonValue(withoutHistory);
}

function documentsContentDiffer(
    storedRoot: Doc<Record<string, unknown>>,
    externalRoot: Doc<Record<string, unknown>>
): boolean {
    return (
        JSON.stringify(projectComparableContent(storedRoot)) !==
        JSON.stringify(projectComparableContent(externalRoot))
    );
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

/** Compare the stored browser project in IndexedDB against an external `.sdaw` project bundle without mutating either. */
export async function compareStoredProjectWithExternal(
    externalBytes: Uint8Array,
    projectId: string,
    options?: { maxSupportedDocumentVersion?: number }
): Promise<
    | { status: 'no-stored-project' }
    | { status: 'different-project' }
    | { status: 'equal' }
    | { status: 'stored-ahead'; contentDiffers: boolean }
    | { status: 'external-ahead' }
    | { status: 'divergent'; contentDiffers: boolean; storedRootBytes: Uint8Array; storedProjectName: string }
> {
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

    if (
        options?.maxSupportedDocumentVersion !== undefined &&
        isRecord(storedRoot) &&
        typeof storedRoot.version === 'number' &&
        Number.isInteger(storedRoot.version) &&
        storedRoot.version > options.maxSupportedDocumentVersion
    ) {
        throw createNewerDocumentVersionError(
            `Project document version ${storedRoot.version} requires a newer version of Sourdaw`
        );
    }

    if (!isRecord(storedRoot) || !isRecord(storedRoot.projectMeta) || storedRoot.projectMeta.projectId !== projectId) {
        return { status: 'different-project' };
    }

    const externalBundle = decodeSdawFile(externalBytes);
    const externalRootBytes = externalBundle.get(DOC_PREFIX_ROOT);
    if (!externalRootBytes) {
        throw new Error('Project directory document has no root');
    }
    const externalRoot = load<Record<string, unknown>>(externalRootBytes);

    const storedHeads = getHeads(storedRoot);
    const externalHeads = getHeads(externalRoot);
    if (headsEqual(storedHeads, externalHeads)) {
        return { status: 'equal' };
    }

    const storedContainsExternal = retainsActiveFrontier(storedRoot, externalHeads);
    const externalContainsStored = retainsActiveFrontier(externalRoot, storedHeads);
    if (storedContainsExternal && externalContainsStored) {
        return { status: 'equal' };
    }

    if (storedContainsExternal) {
        return { status: 'stored-ahead', contentDiffers: documentsContentDiffer(storedRoot, externalRoot) };
    }
    if (externalContainsStored) {
        return { status: 'external-ahead' };
    }

    const storedRootBytes = save(storedRoot);
    const storedProjectName =
        typeof storedRoot.projectMeta.name === 'string' && storedRoot.projectMeta.name.trim().length > 0
            ? storedRoot.projectMeta.name
            : 'Untitled Project';
    return {
        status: 'divergent',
        contentDiffers: documentsContentDiffer(storedRoot, externalRoot),
        storedRootBytes,
        storedProjectName,
    };
}
