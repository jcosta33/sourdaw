import { change, clone, from, getLastLocalChange, load, merge, save } from '@automerge/automerge';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DOC_PREFIX_ROOT } from '../../models/CrdtDocumentTypes';
import { compareStoredProjectWithExternal } from '../compareStoredProjectWithExternal';
import { isNewerDocumentVersionError } from '../isNewerDocumentVersionError';
import { packageRootDocument } from '../packageRootDocument';

type TestPersistenceSnapshot = {
    authority: { epoch: string; revision: number; rootLineage: string };
    bundle: Map<string, Uint8Array> | null;
};

type TestRootDoc = {
    version?: number;
    projectMeta: {
        projectId: string;
        name: string;
        updatedAt: number;
    };
    tracks?: {
        tracks: Array<{ id: string; name: string }>;
    };
    arrangements?: {
        activeArrangementId: string;
        arrangements: Array<{ id: string; name: string; tracks?: { tracks: Array<{ id: string; name: string }> } }>;
    };
    actionHistory?: Array<{ id: string; label: string }>;
    commandBatchIdempotency?: Record<string, unknown>;
};

const mocks = vi.hoisted(() => ({
    loadPersistenceSnapshotFromIdb: vi.fn<() => Promise<TestPersistenceSnapshot | null>>(),
}));

vi.mock('../../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb', () => ({
    loadPersistenceSnapshotFromIdb: mocks.loadPersistenceSnapshotFromIdb,
}));

const PROJECT_ID = '405e744b-dead-843a-9395-86fdcd66368c';

function createBaseRoot(overrides: Partial<TestRootDoc> = {}) {
    return from<TestRootDoc>({
        version: 3,
        projectMeta: {
            projectId: PROJECT_ID,
            name: 'Night Shift',
            updatedAt: 1000,
        },
        tracks: {
            tracks: [{ id: 'track-1', name: 'Drums' }],
        },
        arrangements: {
            activeArrangementId: 'arr-1',
            arrangements: [
                {
                    id: 'arr-1',
                    name: 'Main',
                    tracks: { tracks: [{ id: 'track-1', name: 'Drums' }] },
                },
            ],
        },
        actionHistory: [{ id: 'act-1', label: 'Create track' }],
        commandBatchIdempotency: {},
        ...overrides,
    });
}

function setStoredBundle(bundle: Map<string, Uint8Array> | null): void {
    if (bundle === null) {
        mocks.loadPersistenceSnapshotFromIdb.mockResolvedValue(null);
        return;
    }
    mocks.loadPersistenceSnapshotFromIdb.mockResolvedValue({
        authority: { epoch: 'epoch-1', revision: 1, rootLineage: 'main' },
        bundle,
    });
}

describe('compareStoredProjectWithExternal', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        setStoredBundle(null);
    });

    it('returns no-stored-project when IDB has no snapshot, no bundle, no root, or corrupt root bytes', async () => {
        const externalBytes = packageRootDocument(save(createBaseRoot())).sdaw;

        await expect(compareStoredProjectWithExternal(externalBytes, PROJECT_ID)).resolves.toEqual({
            status: 'no-stored-project',
        });

        mocks.loadPersistenceSnapshotFromIdb.mockResolvedValueOnce({
            authority: { epoch: 'epoch-1', revision: 1, rootLineage: 'main' },
            bundle: null,
        });
        await expect(compareStoredProjectWithExternal(externalBytes, PROJECT_ID)).resolves.toEqual({
            status: 'no-stored-project',
        });

        setStoredBundle(new Map([['branch_1', new Uint8Array([1, 2, 3])]]));
        await expect(compareStoredProjectWithExternal(externalBytes, PROJECT_ID)).resolves.toEqual({
            status: 'no-stored-project',
        });

        setStoredBundle(new Map([[DOC_PREFIX_ROOT, new Uint8Array([0, 1, 2, 3, 4])]]));
        await expect(compareStoredProjectWithExternal(externalBytes, PROJECT_ID)).resolves.toEqual({
            status: 'no-stored-project',
        });
    });

    it('returns different-project when the stored root belongs to another projectId', async () => {
        const storedRoot = createBaseRoot({
            projectMeta: { projectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Other', updatedAt: 1000 },
        });
        setStoredBundle(new Map([[DOC_PREFIX_ROOT, save(storedRoot)]]));
        const externalBytes = packageRootDocument(save(createBaseRoot())).sdaw;

        await expect(compareStoredProjectWithExternal(externalBytes, PROJECT_ID)).resolves.toEqual({
            status: 'different-project',
        });
    });

    it('returns equal when stored and external heads match, including with incremental IDB chunks', async () => {
        const base = createBaseRoot();
        const baseBytes = save(base);
        const updated = change(clone(base), (draft) => {
            draft.tracks?.tracks.push({ id: 'track-2', name: 'Bass' });
        });
        const incremental = getLastLocalChange(updated);
        if (!incremental) {
            throw new Error('Expected incremental Automerge change');
        }
        setStoredBundle(
            new Map([
                [DOC_PREFIX_ROOT, baseBytes],
                [`${DOC_PREFIX_ROOT}:incremental:1000-0`, incremental],
            ])
        );
        const externalBytes = packageRootDocument(save(updated)).sdaw;

        await expect(compareStoredProjectWithExternal(externalBytes, PROJECT_ID)).resolves.toEqual({
            status: 'equal',
        });
    });

    it('returns stored-ahead with contentDiffers=true when browser added a track after folder save', async () => {
        const folderDoc = createBaseRoot();
        const browserDoc = change(clone(folderDoc), (draft) => {
            draft.tracks?.tracks.push({ id: 'track-2', name: 'Synth' });
        });
        setStoredBundle(new Map([[DOC_PREFIX_ROOT, save(browserDoc)]]));
        const externalBytes = packageRootDocument(save(folderDoc)).sdaw;

        await expect(compareStoredProjectWithExternal(externalBytes, PROJECT_ID)).resolves.toEqual({
            status: 'stored-ahead',
            contentDiffers: true,
        });
    });

    it('returns stored-ahead with contentDiffers=false when browser only updated metadata/save-write slots', async () => {
        const folderDoc = createBaseRoot();
        const browserDoc = change(clone(folderDoc), (draft) => {
            draft.projectMeta.updatedAt = 9999;
            draft.actionHistory?.push({ id: 'act-2', label: 'Save checkpoint' });
            draft.commandBatchIdempotency = { 'batch-1': { status: 'committed' } };
            if (draft.arrangements?.arrangements[0]) {
                draft.arrangements.arrangements[0].tracks = {
                    tracks: [{ id: 'stale-copy', name: 'Duplicated Active Snapshot' }],
                };
            }
        });
        setStoredBundle(new Map([[DOC_PREFIX_ROOT, save(browserDoc)]]));
        const externalBytes = packageRootDocument(save(folderDoc)).sdaw;

        await expect(compareStoredProjectWithExternal(externalBytes, PROJECT_ID)).resolves.toEqual({
            status: 'stored-ahead',
            contentDiffers: false,
        });
    });

    it('returns external-ahead when folder strictly contains browser heads even if browser updatedAt is newer', async () => {
        const ancestor = createBaseRoot({
            projectMeta: { projectId: PROJECT_ID, name: 'Night Shift', updatedAt: 5000 },
        });
        const folderDoc = change(clone(ancestor), (draft) => {
            draft.tracks?.tracks.push({ id: 'track-2', name: 'From Folder' });
            draft.projectMeta.updatedAt = 2000;
        });
        setStoredBundle(new Map([[DOC_PREFIX_ROOT, save(ancestor)]]));
        const externalBytes = packageRootDocument(save(folderDoc)).sdaw;

        await expect(compareStoredProjectWithExternal(externalBytes, PROJECT_ID)).resolves.toEqual({
            status: 'external-ahead',
        });
    });

    it('returns divergent with contentDiffers=true and loadable storedRootBytes when both edited independently', async () => {
        const ancestor = createBaseRoot();
        const browserDoc = change(clone(ancestor), (draft) => {
            draft.tracks?.tracks.push({ id: 'track-browser', name: 'Browser Lead' });
        });
        const folderDoc = change(clone(ancestor), (draft) => {
            draft.tracks?.tracks.push({ id: 'track-folder', name: 'Folder Pad' });
        });
        setStoredBundle(new Map([[DOC_PREFIX_ROOT, save(browserDoc)]]));
        const externalBytes = packageRootDocument(save(folderDoc)).sdaw;

        const result = await compareStoredProjectWithExternal(externalBytes, PROJECT_ID);
        expect(result).toMatchObject({
            status: 'divergent',
            contentDiffers: true,
            storedProjectName: 'Night Shift',
        });
        if (result.status !== 'divergent') {
            throw new Error('Expected divergent result');
        }
        const loaded = load<TestRootDoc>(result.storedRootBytes);
        expect(loaded.projectMeta.projectId).toBe(PROJECT_ID);
        expect(loaded.tracks?.tracks).toEqual([
            { id: 'track-1', name: 'Drums' },
            { id: 'track-browser', name: 'Browser Lead' },
        ]);
    });

    it('returns divergent with contentDiffers=true when history was discarded on unrelated docs sharing projectId', async () => {
        const browserDoc = createBaseRoot();
        const folderDoc = change(createBaseRoot(), (draft) => {
            draft.tracks?.tracks.push({ id: 'track-2', name: 'Rebuilt Without Shared History' });
        });
        setStoredBundle(new Map([[DOC_PREFIX_ROOT, save(browserDoc)]]));
        const externalBytes = packageRootDocument(save(folderDoc)).sdaw;

        const result = await compareStoredProjectWithExternal(externalBytes, PROJECT_ID);
        expect(result).toMatchObject({
            status: 'divergent',
            contentDiffers: true,
            storedProjectName: 'Night Shift',
        });
    });

    it('returns divergent with contentDiffers=false when history was discarded but only metadata differs', async () => {
        const browserDoc = createBaseRoot({
            projectMeta: { projectId: PROJECT_ID, name: 'Night Shift', updatedAt: 9000 },
            actionHistory: [{ id: 'act-browser', label: 'Browser history' }],
            commandBatchIdempotency: { a: 1 },
        });
        const folderDoc = createBaseRoot({
            projectMeta: { projectId: PROJECT_ID, name: 'Night Shift', updatedAt: 1000 },
            actionHistory: [{ id: 'act-folder', label: 'Folder history' }],
            commandBatchIdempotency: { b: 2 },
        });
        setStoredBundle(new Map([[DOC_PREFIX_ROOT, save(browserDoc)]]));
        const externalBytes = packageRootDocument(save(folderDoc)).sdaw;

        const result = await compareStoredProjectWithExternal(externalBytes, PROJECT_ID);
        expect(result).toMatchObject({
            status: 'divergent',
            contentDiffers: false,
            storedProjectName: 'Night Shift',
        });
    });

    it('throws NewerDocumentVersionError when stored root version exceeds maxSupportedDocumentVersion', async () => {
        const newerStoredDoc = createBaseRoot({ version: 99 });
        setStoredBundle(new Map([[DOC_PREFIX_ROOT, save(newerStoredDoc)]]));
        const externalBytes = packageRootDocument(save(createBaseRoot())).sdaw;

        let caught: unknown;
        try {
            await compareStoredProjectWithExternal(externalBytes, PROJECT_ID, { maxSupportedDocumentVersion: 3 });
        } catch (error) {
            caught = error;
        }
        expect(isNewerDocumentVersionError(caught)).toBe(true);
    });

    it('returns different-project when an unrelated newer-version project is stored in IDB', async () => {
        const unrelatedNewerDoc = createBaseRoot({
            version: 99,
            projectMeta: { projectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Future Other', updatedAt: 1000 },
        });
        setStoredBundle(new Map([[DOC_PREFIX_ROOT, save(unrelatedNewerDoc)]]));
        const externalBytes = packageRootDocument(save(createBaseRoot())).sdaw;

        await expect(
            compareStoredProjectWithExternal(externalBytes, PROJECT_ID, { maxSupportedDocumentVersion: 3 })
        ).resolves.toEqual({ status: 'different-project' });
    });

    it('assembles multiple out-of-order incremental IDB chunks in sequence order', async () => {
        const base = createBaseRoot();
        const baseBytes = save(base);
        const step1 = change(clone(base), (draft) => {
            draft.tracks?.tracks.push({ id: 'track-2', name: 'Bass' });
        });
        const chunk1 = getLastLocalChange(step1);
        const step2 = change(clone(step1), (draft) => {
            draft.tracks?.tracks.push({ id: 'track-3', name: 'Lead' });
        });
        const chunk2 = getLastLocalChange(step2);
        if (!chunk1 || !chunk2) {
            throw new Error('Expected incremental Automerge changes');
        }
        setStoredBundle(
            new Map([
                [DOC_PREFIX_ROOT, baseBytes],
                [`${DOC_PREFIX_ROOT}:incremental:1000-a`, chunk2],
                [`${DOC_PREFIX_ROOT}:incremental:1000-2`, chunk1],
            ])
        );
        const externalBytes = packageRootDocument(save(step2)).sdaw;

        await expect(compareStoredProjectWithExternal(externalBytes, PROJECT_ID)).resolves.toEqual({
            status: 'equal',
        });
    });

    it('classifies multi-head concurrent frontiers as equal or divergent accurately', async () => {
        const base = createBaseRoot();
        const branchA = change(clone(base), (draft) => {
            draft.tracks?.tracks.push({ id: 'track-a', name: 'Branch A' });
        });
        const branchB = change(clone(base), (draft) => {
            draft.tracks?.tracks.push({ id: 'track-b', name: 'Branch B' });
        });
        const branchC = change(clone(base), (draft) => {
            draft.tracks?.tracks.push({ id: 'track-c', name: 'Branch C' });
        });

        const mergedAB = merge(clone(branchA), branchB);
        const mergedBA = merge(clone(branchB), branchA);
        setStoredBundle(new Map([[DOC_PREFIX_ROOT, save(mergedAB)]]));
        await expect(
            compareStoredProjectWithExternal(packageRootDocument(save(mergedBA)).sdaw, PROJECT_ID)
        ).resolves.toEqual({ status: 'equal' });

        const mergedAC = merge(clone(branchA), branchC);
        await expect(
            compareStoredProjectWithExternal(packageRootDocument(save(mergedAC)).sdaw, PROJECT_ID)
        ).resolves.toMatchObject({ status: 'divergent', contentDiffers: true });
    });
});
