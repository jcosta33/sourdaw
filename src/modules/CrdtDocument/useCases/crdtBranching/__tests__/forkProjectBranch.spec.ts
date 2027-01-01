import { describe, it, expect, vi, beforeEach } from 'vitest';

import { branchSwitchTransport } from '../branchSwitchTransport';
import { forkProjectBranch } from '../forkProjectBranch';

const SOURCE_DOC = { tag: 'source' };
const CLONED_DOC = { tag: 'cloned' };

const mocks = vi.hoisted(() => ({
    flushAutomergeStorageWrites: vi.fn(),
    getDoc: vi.fn(),
    hasDoc: vi.fn(() => false),
    insertDoc: vi.fn(),
    replaceDoc: vi.fn(),
    replaceRootPreservingLivePlayback: vi.fn(),
    replaceRootContentPreservingIdentity: vi.fn(),
    removeDoc: vi.fn(),
    rootIdentityEpoch: 1,
    storeValue: { branches: [{ branchId: 'main', rootDocId: 'root' }], activeBranchId: 'main' },
    storeSet: vi.fn(),
    captureRevision: vi.fn(() => 4),
    commit: vi.fn(async (): Promise<{ status: string; revision?: number; reason?: string }> => {
        return { status: 'committed', revision: 5 };
    }),
    compactProject: vi.fn(),
    loadCrdtProject: vi.fn(() => Promise.resolve(true)),
    runCrdtPersistenceOperation: vi.fn(() => Promise.resolve()),
    projectCrdtToStores: vi.fn(),
    clone: vi.fn(() => CLONED_DOC),
    getHeads: vi.fn(() => ['h1']),
    hasActiveRecording: vi.fn(() => false),
    stopRecording: vi.fn(() => Promise.resolve()),
}));

vi.mock('@automerge/automerge', () => ({
    clone: mocks.clone,
    getHeads: mocks.getHeads,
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
        replaceRootPreservingLivePlayback: mocks.replaceRootPreservingLivePlayback,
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

branchSwitchTransport.configure({
    isIdle: () => true,
    stop: () => Promise.resolve(),
    hasActiveRecording: mocks.hasActiveRecording,
    stopRecording: mocks.stopRecording,
});

describe('forkProjectBranch', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.hasActiveRecording.mockReturnValue(false);
        mocks.stopRecording.mockResolvedValue(undefined);
        mocks.flushAutomergeStorageWrites.mockImplementation(() => undefined);
        mocks.clone.mockReturnValue(CLONED_DOC);
        mocks.getHeads.mockReturnValue(['h1']);
        mocks.getDoc.mockImplementation((id: string) => (id === 'root' ? SOURCE_DOC : undefined));
        mocks.rootIdentityEpoch = 1;
        mocks.replaceDoc.mockImplementation((id: string) => {
            if (id === 'root') {
                mocks.rootIdentityEpoch++;
            }
        });
        mocks.replaceRootPreservingLivePlayback.mockImplementation(() => {
            mocks.rootIdentityEpoch++;
        });
        mocks.compactProject.mockResolvedValue(undefined);
        mocks.loadCrdtProject.mockResolvedValue(true);
        mocks.captureRevision.mockReturnValue(4);
        mocks.commit.mockResolvedValue({ status: 'committed', revision: 5 });
    });

    it('repoints the root slot at the forked doc so post-fork edits route to the new branch', async () => {
        await forkProjectBranch('feature');

        // Regression: fork must replace the root with <forked> — without it, edits
        // keep landing in the source branch while the UI shows the new branch.
        expect(mocks.replaceRootPreservingLivePlayback).toHaveBeenCalledWith(CLONED_DOC);

        // The fork is also stored under its own branch slot.
        expect(mocks.insertDoc).toHaveBeenCalledWith('branch_main', CLONED_DOC);
        const insertCall = mocks.insertDoc.mock.calls.find(([id]) => id !== 'branch_main');
        if (!insertCall) {
            throw new Error('Expected the fork branch backing insert');
        }
        expect(insertCall[0]).toMatch(/^branch_/);
        expect(insertCall[1]).toBe(CLONED_DOC);
    });

    it('flushes deferred storage before reading the source and replacing the root slot', async () => {
        const order: string[] = [];
        mocks.flushAutomergeStorageWrites.mockImplementation(() => {
            order.push('flush');
        });
        mocks.getDoc.mockImplementation((id: string) => {
            order.push(`get:${id}`);
            return id === 'root' ? SOURCE_DOC : undefined;
        });
        mocks.replaceRootPreservingLivePlayback.mockImplementation(() => {
            order.push('replace');
        });

        await forkProjectBranch('feature');

        expect(mocks.flushAutomergeStorageWrites).toHaveBeenCalledTimes(2);
        expect(order[0]).toBe('flush');
        expect(order.indexOf('flush', 1)).toBeLessThan(order.indexOf('replace'));
    });

    it('marks the new branch active and persists', async () => {
        const branchId = await forkProjectBranch('feature');

        expect(mocks.runCrdtPersistenceOperation).toHaveBeenCalledWith({
            type: 'root-lineage-transition',
            from: 'main',
            to: branchId,
        });
        expect(mocks.commit).toHaveBeenCalledWith({
            expectedRevision: 4,
            next: expect.objectContaining({ activeBranchId: branchId }),
            projectionScope: expect.any(Function),
        });
        expect(mocks.compactProject).toHaveBeenCalledOnce();
        expect(mocks.projectCrdtToStores).toHaveBeenCalled();
    });

    it('rejects and restores the source branch when persistence fails', async () => {
        const error = new Error('persist failed');
        mocks.compactProject.mockRejectedValueOnce(error);
        const rootIdentity = mocks.rootIdentityEpoch;

        await expect(forkProjectBranch('feature')).rejects.toBe(error);
        expect(mocks.loadCrdtProject).toHaveBeenCalledOnce();
        expect(mocks.storeSet).toHaveBeenLastCalledWith(mocks.storeValue);
        // The fork's own commit is the only revision this transition may undo,
        // so the rollback is a compare-and-swap against the one it produced.
        expect(mocks.commit).toHaveBeenLastCalledWith({ expectedRevision: 5, next: mocks.storeValue });
        expect(mocks.removeDoc).toHaveBeenCalledTimes(2);
        expect(mocks.rootIdentityEpoch).toBeGreaterThan(rootIdentity);
    });

    it('restores the source branch when the durable commit is refused', async () => {
        mocks.commit.mockResolvedValueOnce({ status: 'refused', reason: 'conflict' });

        await expect(forkProjectBranch('feature')).rejects.toThrow(/Branch state could not be persisted \(conflict\)/);

        // A refused commit unwinds like a failed persistence: the documents go
        // back and nothing rolls back a revision this transition never wrote.
        expect(mocks.removeDoc).toHaveBeenCalledTimes(2);
        expect(mocks.commit).toHaveBeenCalledTimes(1);
        expect(mocks.projectCrdtToStores).toHaveBeenCalled();
        // Memory is left exactly where the refused transaction put it. The
        // authority hydrates the store from the envelope it read before
        // refusing, so writing the captured pre-fork list back here would
        // replace a fresh durable list with a stale one.
        expect(mocks.storeSet).not.toHaveBeenCalled();
    });

    it('throws when there is no root document to fork', async () => {
        mocks.getDoc.mockReturnValue(undefined);
        await expect(forkProjectBranch('feature')).rejects.toThrow(/No root document/);
    });

    it('throws without stopping recording when there is no root document to fork', async () => {
        mocks.hasActiveRecording.mockReturnValue(true);
        mocks.getDoc.mockReturnValue(undefined);
        await expect(forkProjectBranch('feature')).rejects.toThrow(/No root document/);
        expect(mocks.stopRecording).not.toHaveBeenCalled();
    });

    it('settles an active recording before replacing the root document', async () => {
        const order: string[] = [];
        mocks.hasActiveRecording.mockReturnValueOnce(true).mockReturnValueOnce(false);
        mocks.stopRecording.mockImplementationOnce(async () => {
            order.push('stopRecording');
        });
        mocks.replaceRootPreservingLivePlayback.mockImplementationOnce(() => {
            order.push('replaceRootPreservingLivePlayback');
            mocks.rootIdentityEpoch++;
        });

        await forkProjectBranch('feature');

        expect(mocks.stopRecording).toHaveBeenCalledOnce();
        expect(order).toEqual(['stopRecording', 'replaceRootPreservingLivePlayback']);
    });

    it('aborts the fork when settling the active recording fails', async () => {
        const error = new Error('stop recording failed');
        mocks.hasActiveRecording.mockReturnValue(true);
        mocks.stopRecording.mockRejectedValueOnce(error);

        await expect(forkProjectBranch('feature')).rejects.toBe(error);
        expect(mocks.replaceRootPreservingLivePlayback).not.toHaveBeenCalled();
        expect(mocks.insertDoc).not.toHaveBeenCalled();
    });

    it('refuses to replace the root if a recording starts while preparing the fork', async () => {
        mocks.hasActiveRecording.mockReturnValueOnce(false).mockReturnValueOnce(true);

        await expect(forkProjectBranch('feature')).rejects.toThrow(/Recording started while creating a branch/);
        expect(mocks.stopRecording).not.toHaveBeenCalled();
        expect(mocks.replaceRootPreservingLivePlayback).not.toHaveBeenCalled();
        expect(mocks.insertDoc).not.toHaveBeenCalled();
    });

    it('does not call stopRecording when no recording is active', async () => {
        mocks.hasActiveRecording.mockReturnValue(false);

        await forkProjectBranch('feature');

        expect(mocks.stopRecording).not.toHaveBeenCalled();
    });

    it('rejects a concurrent forkProjectBranch call while settling an active recording', async () => {
        const heldStop = Promise.withResolvers<void>();
        mocks.hasActiveRecording.mockReturnValueOnce(true).mockReturnValueOnce(false);
        mocks.stopRecording.mockImplementationOnce(() => heldStop.promise);

        const first = forkProjectBranch('first');
        await expect(forkProjectBranch('second')).rejects.toThrow(/A branch transition is already in progress/);
        expect(mocks.replaceRootPreservingLivePlayback).not.toHaveBeenCalled();
        expect(mocks.insertDoc).not.toHaveBeenCalled();

        heldStop.resolve();
        await first;
        expect(mocks.replaceRootPreservingLivePlayback).toHaveBeenCalledWith(CLONED_DOC);
    });
});
