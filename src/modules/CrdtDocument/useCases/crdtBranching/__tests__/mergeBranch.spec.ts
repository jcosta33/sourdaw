import { describe, it, expect, vi, beforeEach } from 'vitest';

import { mergeBranch } from '../mergeBranch';

const SOURCE_DOC = { tag: 'source', tracks: { tracks: [{ id: 't1' }, { id: 't2' }] } };
const TARGET_DOC = { tag: 'target', tracks: { tracks: [{ id: 't1' }] } };
const ACTIVE_SNAPSHOT = { tag: 'active-snapshot' };
const MERGED_DOC = { tag: 'merged', tracks: { tracks: [{ id: 't1' }, { id: 't2' }] } };

const docs: Record<string, unknown> = {};

const mocks = vi.hoisted(() => ({
    getDoc: vi.fn(),
    hasDoc: vi.fn(),
    insertDoc: vi.fn(),
    replaceDoc: vi.fn(),
    replaceRootContentPreservingIdentity: vi.fn(),
    removeDoc: vi.fn(),
    rootIdentityEpoch: 1,
    storeValue: {
        branches: [
            { branchId: 'main', rootDocId: 'root' },
            { branchId: 'feat', rootDocId: 'branch_feat' },
            { branchId: 'src', rootDocId: 'branch_src' },
        ],
        activeBranchId: 'feat',
    },
    compactProject: vi.fn(),
    flushAutomergeStorageWrites: vi.fn(),
    loadCrdtProject: vi.fn(() => Promise.resolve(true)),
    runCrdtPersistenceOperation: vi.fn(() => Promise.resolve()),
    projectCrdtToStores: vi.fn(),
    getHeads: vi.fn((doc: { tag?: string }) => (doc.tag === 'merged' ? ['head-merged'] : ['head-target'])),
    merge: vi.fn(() => MERGED_DOC),
    change: vi.fn((doc: unknown) => doc),
    clone: vi.fn((doc: unknown) => structuredClone(doc)),
    storeSet: vi.fn(),
    captureRevision: vi.fn(() => 4),
    commit: vi.fn(async (): Promise<{ status: string; revision?: number; reason?: string }> => {
        return { status: 'committed', revision: 5 };
    }),
}));

vi.mock('@automerge/automerge', () => ({
    getHeads: mocks.getHeads,
    merge: mocks.merge,
    change: mocks.change,
    clone: mocks.clone,
}));
vi.mock('#/infra/store/storage/createAutomergeStorage', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/infra/store/storage/createAutomergeStorage')>()),
    flushAutomergeStorageWrites: mocks.flushAutomergeStorageWrites,
}));
vi.mock('../../../repositories/automergeRepository', () => ({
    automergeRepository: {
        getDoc: mocks.getDoc,
        getDocumentIdentityEpoch: () => mocks.rootIdentityEpoch,
        getRootId: () => 'root',
        getRootIdentityEpoch: () => mocks.rootIdentityEpoch,
        hasDoc: mocks.hasDoc,
        insertDoc: mocks.insertDoc,
        replaceDoc: mocks.replaceDoc,
        replaceRootContentPreservingIdentity: mocks.replaceRootContentPreservingIdentity,
        removeDoc: mocks.removeDoc,
    },
}));
vi.mock('../../../stores/branchStore', () => ({
    get branchStore() {
        return { value: mocks.storeValue, set: mocks.storeSet };
    },
}));
vi.mock('../../../repositories/branchStateAuthority', () => ({
    branchStateAuthority: {
        captureRevision: mocks.captureRevision,
        readDurableState: () => mocks.storeValue,
        commit: mocks.commit,
    },
}));
vi.mock('../../compactProject', () => ({ compactProject: mocks.compactProject }));
vi.mock('../../loadCrdtProject', () => ({ loadCrdtProject: mocks.loadCrdtProject }));
vi.mock('../../runCrdtPersistenceOperation', () => ({
    runCrdtPersistenceOperation: mocks.runCrdtPersistenceOperation,
}));
vi.mock('../../projection/projectProjection', () => ({ projectCrdtToStores: mocks.projectCrdtToStores }));

describe('mergeBranch', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        docs.root = TARGET_DOC;
        docs.branch_feat = ACTIVE_SNAPSHOT;
        docs.branch_src = SOURCE_DOC;
        mocks.getDoc.mockImplementation((id: string) => docs[id]);
        mocks.hasDoc.mockImplementation((id: string) => id in docs);
        mocks.insertDoc.mockImplementation((id: string, doc: unknown) => {
            docs[id] = doc;
        });
        mocks.replaceDoc.mockImplementation((id: string, doc: unknown) => {
            docs[id] = doc;
            if (id === 'root') {
                mocks.rootIdentityEpoch++;
            }
        });
        mocks.replaceRootContentPreservingIdentity.mockImplementation((doc: unknown) => {
            docs.root = doc;
        });
        mocks.removeDoc.mockImplementation((id: string) => {
            delete docs[id];
        });
        mocks.getHeads.mockImplementation((doc: { tag?: string }) =>
            doc.tag === 'merged' ? ['head-merged'] : ['head-target']
        );
        mocks.merge.mockReturnValue(MERGED_DOC);
        mocks.flushAutomergeStorageWrites.mockImplementation(() => undefined);
        mocks.storeValue.activeBranchId = 'feat';
        mocks.rootIdentityEpoch = 1;
        mocks.compactProject.mockResolvedValue(undefined);
        mocks.loadCrdtProject.mockResolvedValue(true);
        mocks.captureRevision.mockReturnValue(4);
        mocks.commit.mockResolvedValue({ status: 'committed', revision: 5 });
    });

    it('merges the source into the active branch, refreshes its snapshot, and returns outcome', async () => {
        const rootIdentity = mocks.rootIdentityEpoch;
        const outcome = await mergeBranch('src');

        // Regression: merge resolves the active branch (feat) and merges source
        // into the root slot, then mirrors the result back to branch_feat so the
        // merge survives a later switch away.
        expect(mocks.merge).toHaveBeenCalledWith(TARGET_DOC, SOURCE_DOC);
        expect(mocks.replaceRootContentPreservingIdentity).toHaveBeenCalledWith(MERGED_DOC);
        expect(outcome).toEqual({ tracksAdded: 1, documentsMerged: 1, documentsNew: 0 });
        const snapshot = mocks.replaceDoc.mock.calls.find((c) => c[0] === 'branch_feat');
        expect(snapshot).toBeDefined();
        expect(mocks.compactProject).toHaveBeenCalledOnce();
        expect(mocks.rootIdentityEpoch).toBe(rootIdentity);
        // A merge changes documents, not the branch list: it must not consume a
        // durable revision, or a concurrent fork would be refused for nothing.
        expect(mocks.commit).not.toHaveBeenCalled();
    });

    it('reports zero documentsMerged and zero tracksAdded when projects are already in sync', async () => {
        const syncedDoc = { tag: 'synced', tracks: { tracks: [{ id: 't1' }] } };
        mocks.merge.mockReturnValueOnce(syncedDoc);
        mocks.getHeads.mockReturnValue(['head-same']);

        const outcome = await mergeBranch('src');

        expect(outcome).toEqual({ tracksAdded: 0, documentsMerged: 0, documentsNew: 0 });
    });

    it('flushes deferred root writes before reading the active branch', async () => {
        const flushedTarget = { tag: 'flushed-target' };
        mocks.flushAutomergeStorageWrites.mockImplementationOnce(() => {
            docs.root = flushedTarget;
        });

        await mergeBranch('src');

        expect(mocks.merge).toHaveBeenCalledWith(flushedTarget, SOURCE_DOC);
    });

    it('rejects and restores the active branch when persistence fails', async () => {
        const error = new Error('persist failed');
        mocks.compactProject.mockRejectedValueOnce(error);
        mocks.loadCrdtProject.mockResolvedValueOnce(false);
        const rootIdentity = mocks.rootIdentityEpoch;

        await expect(mergeBranch('src')).rejects.toBe(error);
        expect(mocks.loadCrdtProject).toHaveBeenCalledOnce();
        // A merge leaves the branch list alone, so it never commits — and with
        // no commit there is neither a revision to swap back nor a hydration to
        // undo. Writing the captured list back here would replace whatever is
        // durable now with a snapshot this transition never superseded.
        expect(mocks.commit).not.toHaveBeenCalled();
        expect(mocks.storeSet).not.toHaveBeenCalled();
        expect(docs.root).toEqual(TARGET_DOC);
        expect(docs.branch_feat).toEqual(ACTIVE_SNAPSHOT);
        expect(mocks.rootIdentityEpoch).toBe(rootIdentity);
    });

    it('adopts a new root identity when rollback commits a recovery load', async () => {
        const error = new Error('persist failed');
        mocks.compactProject.mockRejectedValueOnce(error);
        mocks.loadCrdtProject.mockImplementationOnce(() => {
            mocks.rootIdentityEpoch++;
            return Promise.resolve(true);
        });
        const rootIdentity = mocks.rootIdentityEpoch;

        await expect(mergeBranch('src')).rejects.toBe(error);

        expect(mocks.rootIdentityEpoch).toBeGreaterThan(rootIdentity);
    });

    it('rejects merging a branch into itself', async () => {
        mocks.storeValue.activeBranchId = 'src';
        await expect(mergeBranch('src')).rejects.toThrow(/into itself/);
        expect(mocks.merge).not.toHaveBeenCalled();
    });

    it('throws when the source branch is unknown', async () => {
        await expect(mergeBranch('ghost')).rejects.toThrow(/Source branch not found/);
    });

    it('throws when a document is missing', async () => {
        docs.branch_src = undefined;
        await expect(mergeBranch('src')).rejects.toThrow(/missing documents/);
    });
});
