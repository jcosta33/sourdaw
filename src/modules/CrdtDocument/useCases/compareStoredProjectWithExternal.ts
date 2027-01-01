import { type Doc, type Heads, getHeads, load, save, toJS } from '@automerge/automerge';

import { createNewerDocumentVersionError } from '../errors/NewerDocumentVersionError';
import { DOC_PREFIX_ROOT } from '../models/CrdtDocumentTypes';
import { compareIncrementalKeys } from '../repositories/crdtPersistence/compareIncrementalKeys';
import { concatPersistenceBytes } from '../repositories/crdtPersistence/concatPersistenceBytes';
import { loadPersistenceSnapshotFromIdb } from '../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import { retainsActiveFrontier } from '../repositories/retainsActiveFrontier';

import { projectDocumentWithoutCommandCheckpointOrSaveWrites } from './projectDocumentWithoutCommandCheckpointOrSaveWrites';
import { decodeSdawFile } from './sdawFileFormat/decodeSdawFile';

type StoredExternalComparison =
    | { status: 'no-stored-project' }
    | { status: 'different-project' }
    | { status: 'equal' }
    | { status: 'stored-ahead'; contentDiffers: boolean }
    | { status: 'external-ahead' }
    | { status: 'divergent'; contentDiffers: boolean; storedRootBytes: Uint8Array; storedProjectName: string };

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
    const plain = toJS(document);
    if (!isRecord(plain)) {
        return plain;
    }
    const projected = projectDocumentWithoutCommandCheckpointOrSaveWrites(plain);
    const { actionHistory: _actionHistory, ...withoutHistory } = projected;
    return normalizeJsonValue(withoutHistory);
}

function documentsContentDiffer(
    storedRoot: Doc<Record<string, unknown>>,
    externalRoot: Doc<Record<string, unknown>>
): boolean {
    const stored = JSON.stringify(projectComparableContent(storedRoot));
    const external = JSON.stringify(projectComparableContent(externalRoot));
    return stored !== external;
}

function assertSupportedVersion(root: unknown, maxSupportedDocumentVersion: number | undefined): void {
    if (maxSupportedDocumentVersion === undefined || !isRecord(root)) {
        return;
    }
    if (
        typeof root.version === 'number' &&
        Number.isInteger(root.version) &&
        root.version > maxSupportedDocumentVersion
    ) {
        throw createNewerDocumentVersionError(
            `Project document version ${root.version} requires a newer version of Sourdaw`
        );
    }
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

async function loadStoredRoot(
    projectId: string,
    maxSupportedDocumentVersion: number | undefined
): Promise<
    | { status: 'no-stored-project' }
    | { status: 'different-project' }
    | { status: 'ok'; doc: Doc<Record<string, unknown>> }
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

    const storedProjectId = readProjectId(storedRoot);
    if (storedProjectId !== null && storedProjectId !== projectId) {
        return { status: 'different-project' };
    }

    assertSupportedVersion(storedRoot, maxSupportedDocumentVersion);

    if (storedProjectId !== projectId) {
        return { status: 'different-project' };
    }
    return { status: 'ok', doc: storedRoot };
}

function loadExternalRoot(
    externalBytes: Uint8Array,
    projectId: string,
    maxSupportedDocumentVersion: number | undefined
): Doc<Record<string, unknown>> {
    const externalBundle = decodeSdawFile(externalBytes);
    const externalRootBytes = externalBundle.get(DOC_PREFIX_ROOT);
    if (!externalRootBytes) {
        throw new Error('Project directory document has no root');
    }
    const externalRoot = load<Record<string, unknown>>(externalRootBytes);
    assertSupportedVersion(externalRoot, maxSupportedDocumentVersion);
    if (
        !isRecord(externalRoot) ||
        !isRecord(externalRoot.projectMeta) ||
        externalRoot.projectMeta.projectId !== projectId
    ) {
        throw new Error('Project directory document identity differs from its manifest');
    }
    return externalRoot;
}

function classifyDocumentRelation(
    storedRoot: Doc<Record<string, unknown>>,
    externalRoot: Doc<Record<string, unknown>>
): StoredExternalComparison {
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
    const metaName = isRecord(storedRoot.projectMeta) ? storedRoot.projectMeta.name : undefined;
    const storedProjectName =
        typeof metaName === 'string' && metaName.trim().length > 0 ? metaName : 'Untitled Project';
    return {
        status: 'divergent',
        contentDiffers: documentsContentDiffer(storedRoot, externalRoot),
        storedRootBytes,
        storedProjectName,
    };
}

/**
 * Compare the stored browser project in IndexedDB against an external `.sdaw` project bundle without mutating either.
 */
export async function compareStoredProjectWithExternal(
    externalBytes: Uint8Array,
    projectId: string,
    options?: { maxSupportedDocumentVersion?: number }
): Promise<StoredExternalComparison> {
    const stored = await loadStoredRoot(projectId, options?.maxSupportedDocumentVersion);
    if (stored.status !== 'ok') {
        return stored;
    }
    const externalRoot = loadExternalRoot(externalBytes, projectId, options?.maxSupportedDocumentVersion);
    return classifyDocumentRelation(stored.doc, externalRoot);
}
