import { change, clone, from, getLastLocalChange, save } from '@automerge/automerge';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DOC_PREFIX_ROOT } from '../../models/CrdtDocumentTypes';
import { inspectStoredProjectCopy } from '../inspectStoredProjectCopy';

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

describe('inspectStoredProjectCopy', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        setStoredBundle(null);
    });

    it('returns usable with the trimmed projectName when a matching stored copy exists, including incremental chunks', async () => {
        const base = createBaseRoot({
            projectMeta: { projectId: PROJECT_ID, name: '  Night Shift  ', updatedAt: 1000 },
        });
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

        await expect(
            inspectStoredProjectCopy(PROJECT_ID, { maxSupportedDocumentVersion: 3 })
        ).resolves.toEqual({
            status: 'usable',
            projectName: 'Night Shift',
        });
    });

    it('falls back to Untitled Project when the stored projectMeta.name is blank', async () => {
        const root = createBaseRoot({
            projectMeta: { projectId: PROJECT_ID, name: '   ', updatedAt: 1000 },
        });
        setStoredBundle(new Map([[DOC_PREFIX_ROOT, save(root)]]));

        await expect(inspectStoredProjectCopy(PROJECT_ID)).resolves.toEqual({
            status: 'usable',
            projectName: 'Untitled Project',
        });
    });

    it('returns unavailable when IDB has no snapshot, null bundle, missing root, or corrupt bytes', async () => {
        await expect(inspectStoredProjectCopy(PROJECT_ID)).resolves.toEqual({ status: 'unavailable' });

        mocks.loadPersistenceSnapshotFromIdb.mockResolvedValueOnce({
            authority: { epoch: 'epoch-1', revision: 1, rootLineage: 'main' },
            bundle: null,
        });
        await expect(inspectStoredProjectCopy(PROJECT_ID)).resolves.toEqual({ status: 'unavailable' });

        setStoredBundle(new Map([['branch_1', new Uint8Array([1, 2, 3])]]));
        await expect(inspectStoredProjectCopy(PROJECT_ID)).resolves.toEqual({ status: 'unavailable' });

        setStoredBundle(new Map([[DOC_PREFIX_ROOT, new Uint8Array([0, 1, 2, 3, 4])]]));
        await expect(inspectStoredProjectCopy(PROJECT_ID)).resolves.toEqual({ status: 'unavailable' });
    });

    it('returns unavailable when the stored copy belongs to a different projectId', async () => {
        const other = createBaseRoot({
            projectMeta: {
                projectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                name: 'Other Project',
                updatedAt: 1000,
            },
        });
        setStoredBundle(new Map([[DOC_PREFIX_ROOT, save(other)]]));

        await expect(inspectStoredProjectCopy(PROJECT_ID)).resolves.toEqual({ status: 'unavailable' });
    });

    it('returns unavailable when the stored document version exceeds maxSupportedDocumentVersion', async () => {
        const newer = createBaseRoot({ version: 99 });
        setStoredBundle(new Map([[DOC_PREFIX_ROOT, save(newer)]]));

        await expect(
            inspectStoredProjectCopy(PROJECT_ID, { maxSupportedDocumentVersion: 3 })
        ).resolves.toEqual({ status: 'unavailable' });
    });
});
