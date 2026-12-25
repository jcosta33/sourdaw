import { describe, it, expect, vi, beforeEach } from 'vitest';

import { type captureUndoHistory } from '#/modules/Command/useCases';

import { createCrdtPersistenceRootLineageConflictError } from '../../../errors/CrdtPersistenceRootLineageConflictError';
import { branchSwitchTransport } from '../branchSwitchTransport';
import { switchBranch } from '../switchBranch';

// Derived from the public callable's own return type rather than importing
// Command's private UndoEntry model across the module boundary.
type UndoSnapshot = ReturnType<typeof captureUndoHistory>;
type BranchStoreValue = {
    branches: Array<{ branchId: string; rootDocId: string }>;
    activeBranchId: string;
};
type BranchStateCommitOutcome = { status: string; revision?: number; reason?: string };

const ROOT_LIVE_DOC = { tag: 'root-live' };
const FEATURE_SNAPSHOT = { tag: 'feature-snap' };
const TARGET_SNAPSHOT = { tag: 'target-snap' };

const docs: Record<string, unknown> = {};

function createEmptyUndoSnapshot(): UndoSnapshot {
    return { past: [], future: [], undoTree: null };
}

function createUndoSnapshot(id: string): UndoSnapshot {
    const pastEntry: UndoSnapshot['past'][number] = {
        id,
        kind: 'callback',
        label: 'Move feature clip',
        timestamp: 1,
        source: 'manual',
        undo: () => {},
        redo: () => undefined,
    };
    const futureEntry: UndoSnapshot['future'][number] = {
        id: `${id}-redo`,
        kind: 'callback',
        label: 'Restore feature clip',
        timestamp: 2,
        source: 'manual',
        undo: () => {},
        redo: () => undefined,
    };
    return {
        past: [pastEntry],
        future: [futureEntry],
        undoTree: {
            enabled: true,
            tree: {
                nodes: {
                    [pastEntry.id]: {
                        id: pastEntry.id,
                        entry: pastEntry,
                        parentId: null,
                        children: [futureEntry.id],
                        activeBranch: 0,
                        createdAt: 1,
                        branchLabel: 'Captured feature edits',
                    },
                    [futureEntry.id]: {
                        id: futureEntry.id,
                        entry: futureEntry,
                        parentId: pastEntry.id,
                        children: [],
                        activeBranch: 0,
                        createdAt: 2,
                    },
                },
                currentNodeId: pastEntry.id,
                rootId: 'undo-root',
                nextId: 3,
            },
        },
    };
}

const mocks = vi.hoisted(() => ({
    flushAutomergeStorageWrites: vi.fn(),
    getDoc: vi.fn(),
    getDocIds: vi.fn(),
    getHeads: vi.fn(),
    hasDoc: vi.fn(),
    insertDoc: vi.fn(),
    replaceDoc: vi.fn(),
    replaceRootContentPreservingIdentity: vi.fn(),
    removeDoc: vi.fn(),
    rootIdentityEpoch: 1,
    clearUndoHistory: vi.fn<() => void>(),
    captureUndoHistory: vi.fn<() => UndoSnapshot>(),
    restoreUndoHistory: vi.fn<(snapshot: UndoSnapshot) => void>(),
    undoHistory: createEmptyUndoSnapshot(),
    storeValue: {
        branches: [
            { branchId: 'main', rootDocId: 'root' },
            { branchId: 'feat', rootDocId: 'branch_feat' },
            { branchId: 'other', rootDocId: 'branch_other' },
        ],
        activeBranchId: 'feat',
    },
    storeSet: vi.fn<(state: BranchStoreValue) => void>(),
    captureRevision: vi.fn(() => 4),
    commit: vi.fn<
        (input: {
            expectedRevision: number;
            next: BranchStoreValue;
            projectionScope?: (project: () => void) => void;
        }) => Promise<BranchStateCommitOutcome>
    >(),
    projectCrdtToStores: vi.fn(),
    compactProject: vi.fn(() => Promise.resolve()),
    loadCrdtProject: vi.fn(() => Promise.resolve(true)),
    runCrdtPersistenceOperation: vi.fn(() => Promise.resolve()),
    clone: vi.fn((doc: unknown) => structuredClone(doc)),
    stopPlayback: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    isTransportIdle: vi.fn<() => boolean>(() => true),
}));

vi.mock('@automerge/automerge', () => ({ clone: mocks.clone }));
vi.mock('#/infra/store/storage/createAutomergeStorage', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/infra/store/storage/createAutomergeStorage')>()),
    flushAutomergeStorageWrites: mocks.flushAutomergeStorageWrites,
}));
vi.mock('../../../repositories/automergeRepository', () => ({
    automergeRepository: {
        getDoc: mocks.getDoc,
        getDocIds: mocks.getDocIds,
        getDocumentIdentityEpoch: () => mocks.rootIdentityEpoch,
        getHeads: mocks.getHeads,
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
vi.mock('../../projection/projectProjection', () => ({ projectCrdtToStores: mocks.projectCrdtToStores }));
vi.mock('../../compactProject', () => ({ compactProject: mocks.compactProject }));
vi.mock('../../loadCrdtProject', () => ({ loadCrdtProject: mocks.loadCrdtProject }));
vi.mock('../../runCrdtPersistenceOperation', () => ({
    runCrdtPersistenceOperation: mocks.runCrdtPersistenceOperation,
}));
vi.mock('#/modules/Command/useCases', () => ({
    executeUserAppAction: vi.fn(),
    clearUndoHistory: mocks.clearUndoHistory,
    captureUndoHistory: mocks.captureUndoHistory,
    restoreUndoHistory: mocks.restoreUndoHistory,
}));

branchSwitchTransport.configure({
    isIdle: mocks.isTransportIdle,
    stop: mocks.stopPlayback,
    hasActiveRecording: () => false,
    stopRecording: () => Promise.resolve(),
});

describe('switchBranch', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.stopPlayback.mockResolvedValue(undefined);
        mocks.isTransportIdle.mockReturnValue(true);
        mocks.flushAutomergeStorageWrites.mockImplementation(() => undefined);
        for (const id of Object.keys(docs)) {
            delete docs[id];
        }
        docs.root = ROOT_LIVE_DOC;
        docs.branch_feat = FEATURE_SNAPSHOT;
        docs.branch_other = TARGET_SNAPSHOT;
        mocks.getDoc.mockImplementation((id: string) => docs[id]);
        mocks.getDocIds.mockImplementation(() => Object.keys(docs));
        mocks.getHeads.mockImplementation((id: string) => {
            const doc = docs[id];
            if (!doc || typeof doc !== 'object') {
                return undefined;
            }
            const tag = Reflect.get(doc, 'tag');
            return typeof tag === 'string' ? [`head:${tag}`] : [];
        });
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
        mocks.compactProject.mockResolvedValue(undefined);
        mocks.rootIdentityEpoch = 1;
        mocks.loadCrdtProject.mockResolvedValue(true);
        mocks.runCrdtPersistenceOperation.mockResolvedValue(undefined);
        mocks.undoHistory = createEmptyUndoSnapshot();
        mocks.captureUndoHistory.mockImplementation(() => mocks.undoHistory);
        mocks.clearUndoHistory.mockImplementation(() => {
            mocks.undoHistory = createEmptyUndoSnapshot();
        });
        mocks.restoreUndoHistory.mockImplementation((snapshot) => {
            mocks.undoHistory = snapshot;
        });
        mocks.storeValue = {
            branches: [
                { branchId: 'main', rootDocId: 'root' },
                { branchId: 'feat', rootDocId: 'branch_feat' },
                { branchId: 'other', rootDocId: 'branch_other' },
            ],
            activeBranchId: 'feat',
        };
        mocks.storeSet.mockImplementation((state) => {
            mocks.storeValue = state;
        });
        mocks.captureRevision.mockReturnValue(4);
        // The authority is what projects a committed list into memory, so the
        // stand-in does too: the cases below read the active branch back.
        mocks.commit.mockImplementation(({ expectedRevision, next }) => {
            mocks.storeValue = next;
            return Promise.resolve({ status: 'committed', revision: expectedRevision + 1 });
        });
    });

    it('writes the outgoing branch live edits back to its snapshot before swapping', async () => {
        await switchBranch('other');

        // Regression: the outgoing branch (feat) is not main, so its live root
        // edits must be flushed into branch_feat — otherwise they are lost/aliased.
        const writeback = mocks.replaceDoc.mock.calls.find((c) => c[0] === 'branch_feat');
        expect(writeback).toBeDefined();

        // Then the target's snapshot is swapped into the root slot.
        const swap = mocks.replaceDoc.mock.calls.find((c) => c[0] === 'root');
        expect(swap).toBeDefined();
    });

    it('flushes deferred storage before reading the target and swapping the root slot', async () => {
        const order: string[] = [];
        mocks.flushAutomergeStorageWrites.mockImplementation(() => {
            order.push('flush');
        });
        mocks.getDoc.mockImplementation((id: string) => {
            order.push(`get:${id}`);
            return docs[id];
        });
        mocks.replaceDoc.mockImplementation((id: string) => {
            order.push(`replace:${id}`);
        });
        mocks.insertDoc.mockImplementation((id: string) => {
            order.push(`insert:${id}`);
        });

        await switchBranch('other');

        expect(mocks.flushAutomergeStorageWrites).toHaveBeenCalledTimes(2);
        expect(order[0]).toBe('flush');
        expect(order.indexOf('flush', 1)).toBeLessThan(order.indexOf('replace:root'));
    });

    it('stops the transport before it flushes storage or touches a document', async () => {
        const order: string[] = [];
        mocks.stopPlayback.mockImplementation(() => {
            order.push('stop');
            return Promise.resolve();
        });
        mocks.flushAutomergeStorageWrites.mockImplementation(() => {
            order.push('flush');
        });
        mocks.replaceDoc.mockImplementation((id: string) => {
            order.push(`replace:${id}`);
        });

        await switchBranch('other');

        expect(order[0]).toBe('stop');
        expect(order.indexOf('stop')).toBeLessThan(order.indexOf('flush'));
        expect(order.indexOf('stop')).toBeLessThan(order.indexOf('replace:root'));
    });

    it('leaves the branch, the documents and undo untouched when the transport cannot stop', async () => {
        const stopFailure = new Error('recorder would not flush');
        mocks.stopPlayback.mockRejectedValueOnce(stopFailure);

        await expect(switchBranch('other')).rejects.toBe(stopFailure);

        expect(mocks.replaceDoc).not.toHaveBeenCalled();
        expect(mocks.commit).not.toHaveBeenCalled();
        expect(mocks.clearUndoHistory).not.toHaveBeenCalled();
    });

    it('refuses to replace the root when the transport started rolling during the stop', async () => {
        let rolling = false;
        mocks.stopPlayback.mockImplementation(async () => {
            await Promise.resolve();
            rolling = true;
        });
        mocks.isTransportIdle.mockImplementation(() => !rolling);

        await expect(switchBranch('other')).rejects.toThrow(/transport started while switching branches/);

        expect(mocks.replaceDoc).not.toHaveBeenCalled();
        expect(mocks.insertDoc).not.toHaveBeenCalled();
        expect(mocks.commit).not.toHaveBeenCalled();
        expect(mocks.clearUndoHistory).not.toHaveBeenCalled();
        expect(mocks.storeValue.activeBranchId).toBe('feat');
    });

    it('acts on the branch state as it stands after the stop, not the plan made before it', async () => {
        mocks.storeValue.activeBranchId = 'main';
        mocks.stopPlayback.mockImplementation(() => {
            mocks.storeValue = { ...mocks.storeValue, activeBranchId: 'feat' };
            return Promise.resolve();
        });

        await switchBranch('other');

        expect(mocks.runCrdtPersistenceOperation).toHaveBeenCalledWith({
            type: 'root-lineage-transition',
            from: 'feat',
            to: 'other',
        });
        expect(mocks.insertDoc).not.toHaveBeenCalledWith('branch_main', expect.anything());
        expect(mocks.replaceDoc).toHaveBeenCalledWith('branch_feat', expect.anything());
    });

    it('returns without touching anything when the stop leaves the target already active', async () => {
        mocks.stopPlayback.mockImplementation(() => {
            mocks.storeValue = { ...mocks.storeValue, activeBranchId: 'other' };
            return Promise.resolve();
        });

        await switchBranch('other');

        expect(mocks.replaceDoc).not.toHaveBeenCalled();
        expect(mocks.commit).not.toHaveBeenCalled();
        expect(mocks.clearUndoHistory).not.toHaveBeenCalled();
    });

    it('rejects without touching anything when the stop leaves the target deleted', async () => {
        mocks.stopPlayback.mockImplementation(() => {
            mocks.storeValue = {
                ...mocks.storeValue,
                branches: mocks.storeValue.branches.filter(({ branchId }) => branchId !== 'other'),
            };
            return Promise.resolve();
        });

        await expect(switchBranch('other')).rejects.toThrow(/Branch not found: other/);

        expect(mocks.replaceDoc).not.toHaveBeenCalled();
        expect(mocks.commit).not.toHaveBeenCalled();
        expect(mocks.clearUndoHistory).not.toHaveBeenCalled();
    });

    it('does not stop the transport when the target is already active', async () => {
        await switchBranch('feat');

        expect(mocks.stopPlayback).not.toHaveBeenCalled();
    });

    it('migrates an outgoing legacy main branch to an independent backing document', async () => {
        mocks.storeValue.activeBranchId = 'main';
        await switchBranch('other');

        expect(mocks.insertDoc).toHaveBeenCalledWith('branch_main', expect.anything());
        expect(mocks.replaceDoc).toHaveBeenCalledWith('root', expect.anything());
        const nextState = mocks.commit.mock.calls[0]?.[0].next;
        expect(nextState?.activeBranchId).toBe('other');
        expect(nextState?.branches).toContainEqual(
            expect.objectContaining({ branchId: 'main', rootDocId: 'branch_main' })
        );
    });

    it('persists after the swap', async () => {
        await switchBranch('other');
        expect(mocks.runCrdtPersistenceOperation).toHaveBeenCalledWith({
            type: 'root-lineage-transition',
            from: 'feat',
            to: 'other',
        });
        expect(mocks.commit).toHaveBeenCalledWith({
            expectedRevision: 4,
            next: expect.objectContaining({ activeBranchId: 'other' }),
            projectionScope: expect.any(Function),
        });
        expect(mocks.compactProject).toHaveBeenCalled();
    });

    it('rejects and restores the prior branch when persistence fails', async () => {
        const persistenceFailure = new Error('compaction failed');
        mocks.compactProject.mockRejectedValueOnce(persistenceFailure);
        const rootIdentity = mocks.rootIdentityEpoch;

        await expect(switchBranch('other')).rejects.toBe(persistenceFailure);

        expect(mocks.loadCrdtProject).toHaveBeenCalledOnce();
        expect(mocks.storeSet).toHaveBeenLastCalledWith(expect.objectContaining({ activeBranchId: 'feat' }));
        // The switch's own revision is swapped back, so the durable list stops
        // naming a branch the root slot no longer holds.
        expect(mocks.commit).toHaveBeenLastCalledWith({
            expectedRevision: 5,
            next: expect.objectContaining({ activeBranchId: 'feat' }),
        });
        expect(docs.root).toEqual(ROOT_LIVE_DOC);
        expect(docs.branch_feat).toEqual(FEATURE_SNAPSHOT);
        expect(mocks.rootIdentityEpoch).toBeGreaterThan(rootIdentity);
    });

    it('restores the undo history captured before the swap when the transition rejects', async () => {
        const persistenceFailure = new Error('compaction failed');
        mocks.compactProject.mockRejectedValueOnce(persistenceFailure);
        const preSwitchSnapshot = createUndoSnapshot('undo-1');
        mocks.undoHistory = preSwitchSnapshot;

        await expect(switchBranch('other')).rejects.toBe(persistenceFailure);

        // `apply()` clears undo history as a side effect of swapping the root
        // document; a rejected transition must restore the exact object capture
        // returned before the swap — not a structurally-equal stand-in, and not
        // a snapshot taken after clearUndoHistory() has already run.
        expect(mocks.captureUndoHistory).toHaveBeenCalledOnce();
        expect(mocks.restoreUndoHistory).toHaveBeenCalledOnce();
        expect(mocks.restoreUndoHistory.mock.calls[0]?.[0]).toBe(preSwitchSnapshot);
        expect(mocks.undoHistory).toBe(preSwitchSnapshot);
        expect(mocks.storeValue.activeBranchId).toBe('feat');
        expect(docs.root).toEqual(ROOT_LIVE_DOC);
        expect(docs.branch_feat).toEqual(FEATURE_SNAPSHOT);

        const captureOrder = mocks.captureUndoHistory.mock.invocationCallOrder[0];
        const clearOrder = mocks.clearUndoHistory.mock.invocationCallOrder[0];
        if (captureOrder === undefined || clearOrder === undefined) {
            throw new Error('Expected both captureUndoHistory and clearUndoHistory to have been invoked');
        }
        expect(captureOrder).toBeLessThan(clearOrder);
    });

    it('does not restore outgoing undo history when durable recovery selects another branch', async () => {
        const persistenceFailure = createCrdtPersistenceRootLineageConflictError({
            localRootLineage: 'feat',
            durableRootLineage: 'other',
        });
        const outgoingSnapshot = createUndoSnapshot('undo-outgoing-feat');
        const originalState = mocks.storeValue;
        mocks.undoHistory = outgoingSnapshot;
        mocks.runCrdtPersistenceOperation.mockRejectedValueOnce(persistenceFailure);
        mocks.loadCrdtProject.mockImplementationOnce(() => {
            docs.root = TARGET_SNAPSHOT;
            mocks.storeValue = { ...mocks.storeValue, activeBranchId: 'other' };
            return Promise.resolve(true);
        });

        await expect(switchBranch('other')).rejects.toBe(persistenceFailure);

        expect(mocks.loadCrdtProject).toHaveBeenCalledOnce();
        expect(originalState.activeBranchId).toBe('feat');
        expect(mocks.storeValue.activeBranchId).toBe('other');
        expect(docs.root).toEqual(TARGET_SNAPSHOT);
        expect(mocks.restoreUndoHistory).not.toHaveBeenCalled();
        expect(mocks.undoHistory).toEqual(createEmptyUndoSnapshot());
    });

    it('does not restore outgoing undo when durable recovery changes only branch ownership', async () => {
        const persistenceFailure = createCrdtPersistenceRootLineageConflictError({
            localRootLineage: 'feat',
            durableRootLineage: 'other',
        });
        const outgoingSnapshot = createUndoSnapshot('undo-outgoing-same-content');
        const capturedDocumentHeads = Object.fromEntries(Object.keys(docs).map((id) => [id, mocks.getHeads(id)]));
        mocks.undoHistory = outgoingSnapshot;
        mocks.runCrdtPersistenceOperation.mockRejectedValueOnce(persistenceFailure);
        mocks.loadCrdtProject.mockImplementationOnce(() => {
            mocks.storeValue = { ...mocks.storeValue, activeBranchId: 'other' };
            return Promise.resolve(true);
        });

        await expect(switchBranch('other')).rejects.toBe(persistenceFailure);

        expect(mocks.loadCrdtProject).toHaveBeenCalledOnce();
        expect(mocks.storeValue.activeBranchId).toBe('other');
        expect(Object.keys(docs)).toEqual(Object.keys(capturedDocumentHeads));
        expect(Object.fromEntries(Object.keys(docs).map((id) => [id, mocks.getHeads(id)]))).toEqual(
            capturedDocumentHeads
        );
        expect(mocks.restoreUndoHistory).not.toHaveBeenCalled();
        expect(mocks.undoHistory).toEqual(createEmptyUndoSnapshot());
    });

    it('does not restore outgoing undo history when recovered root heads changed on the same branch', async () => {
        const persistenceFailure = new Error('compaction failed');
        mocks.compactProject.mockRejectedValueOnce(persistenceFailure);
        mocks.undoHistory = createUndoSnapshot('undo-before-root-change');
        mocks.loadCrdtProject.mockImplementationOnce(() => {
            docs.root = { tag: 'root-recovered-change' };
            return Promise.resolve(true);
        });

        await expect(switchBranch('other')).rejects.toBe(persistenceFailure);

        expect(mocks.storeValue.activeBranchId).toBe('feat');
        expect(docs.root).toEqual({ tag: 'root-recovered-change' });
        expect(mocks.restoreUndoHistory).not.toHaveBeenCalled();
        expect(mocks.undoHistory).toEqual(createEmptyUndoSnapshot());
    });

    it('does not restore outgoing undo history when recovered child heads changed on the same branch', async () => {
        const persistenceFailure = new Error('compaction failed');
        docs.child = { tag: 'child-before' };
        mocks.compactProject.mockRejectedValueOnce(persistenceFailure);
        mocks.undoHistory = createUndoSnapshot('undo-before-child-change');
        mocks.loadCrdtProject.mockImplementationOnce(() => {
            docs.child = { tag: 'child-after' };
            return Promise.resolve(true);
        });

        await expect(switchBranch('other')).rejects.toBe(persistenceFailure);

        expect(mocks.storeValue.activeBranchId).toBe('feat');
        expect(mocks.restoreUndoHistory).not.toHaveBeenCalled();
        expect(mocks.undoHistory).toEqual(createEmptyUndoSnapshot());
    });

    it('does not restore outgoing undo history when recovered document membership changed on the same branch', async () => {
        const persistenceFailure = new Error('compaction failed');
        mocks.compactProject.mockRejectedValueOnce(persistenceFailure);
        mocks.undoHistory = createUndoSnapshot('undo-before-membership-change');
        mocks.loadCrdtProject.mockImplementationOnce(() => {
            docs.child = { tag: 'recovered-child' };
            return Promise.resolve(true);
        });

        await expect(switchBranch('other')).rejects.toBe(persistenceFailure);

        expect(mocks.storeValue.activeBranchId).toBe('feat');
        expect(mocks.restoreUndoHistory).not.toHaveBeenCalled();
        expect(mocks.undoHistory).toEqual(createEmptyUndoSnapshot());
    });

    it('does not restore outgoing undo history when the recovered branch reference is unavailable', async () => {
        const persistenceFailure = new Error('compaction failed');
        mocks.compactProject.mockRejectedValueOnce(persistenceFailure);
        mocks.undoHistory = createUndoSnapshot('undo-before-missing-reference');
        mocks.loadCrdtProject.mockImplementationOnce(() => {
            delete docs.root;
            return Promise.resolve(true);
        });

        await expect(switchBranch('other')).rejects.toBe(persistenceFailure);

        expect(mocks.storeValue.activeBranchId).toBe('feat');
        expect(mocks.restoreUndoHistory).not.toHaveBeenCalled();
        expect(mocks.undoHistory).toEqual(createEmptyUndoSnapshot());
    });

    it('preserves the transition failure and clears undo when the recovered reference cannot be inspected', async () => {
        const persistenceFailure = new Error('compaction failed');
        mocks.compactProject.mockRejectedValueOnce(persistenceFailure);
        mocks.undoHistory = createUndoSnapshot('undo-before-inspection-failure');
        mocks.getDocIds
            .mockImplementationOnce(() => Object.keys(docs))
            .mockImplementationOnce(() => {
                throw new Error('recovered reference unavailable');
            });

        await expect(switchBranch('other')).rejects.toBe(persistenceFailure);

        expect(mocks.restoreUndoHistory).not.toHaveBeenCalled();
        expect(mocks.clearUndoHistory).toHaveBeenCalledTimes(2);
        expect(mocks.undoHistory).toEqual(createEmptyUndoSnapshot());
    });

    it('does not restore undo history when the switch succeeds', async () => {
        mocks.undoHistory = createUndoSnapshot('undo-before-success');

        await switchBranch('other');

        expect(mocks.restoreUndoHistory).not.toHaveBeenCalled();
        expect(mocks.undoHistory).toEqual(createEmptyUndoSnapshot());
    });

    it('clears undo history when the root document is swapped', async () => {
        mocks.undoHistory = createUndoSnapshot('undo-before-swap');

        await switchBranch('other');

        // The undo stack's inverse entries are recorded against the outgoing
        // branch's root document; once the root slot is swapped to another
        // branch's document, replaying them would apply an inverse recorded
        // against a document that is no longer active. Same reasoning as
        // switchArrangement clearing undo history on snapshot load.
        expect(mocks.clearUndoHistory).toHaveBeenCalledOnce();
        expect(mocks.undoHistory).toEqual(createEmptyUndoSnapshot());
    });

    it('is a no-op when switching to the already-active branch', async () => {
        const unchangedSnapshot = createUndoSnapshot('undo-before-no-op');
        mocks.undoHistory = unchangedSnapshot;

        await switchBranch('feat');

        expect(mocks.replaceDoc).not.toHaveBeenCalled();
        expect(mocks.storeSet).not.toHaveBeenCalled();
        expect(mocks.commit).not.toHaveBeenCalled();
        expect(mocks.clearUndoHistory).not.toHaveBeenCalled();
        expect(mocks.undoHistory).toBe(unchangedSnapshot);
    });

    it('restores the prior branch and its undo history when the durable commit is refused', async () => {
        const preSwitchSnapshot = createUndoSnapshot('undo-before-refusal');
        mocks.undoHistory = preSwitchSnapshot;
        mocks.commit.mockResolvedValueOnce({ status: 'refused', reason: 'conflict' });

        await expect(switchBranch('other')).rejects.toThrow(/Branch state could not be persisted \(conflict\)/);

        // The refusal means another instance owns a later revision: the switch
        // unwinds documents and undo stack and consumes no revision of its own.
        // The branch list is not among them — the refused transaction left
        // memory on the list it measured the refusal against, and re-seating
        // the captured one would hide that newer list from the user.
        expect(mocks.commit).toHaveBeenCalledTimes(1);
        expect(mocks.storeSet).not.toHaveBeenCalled();
        expect(docs.root).toEqual(ROOT_LIVE_DOC);
        expect(docs.branch_feat).toEqual(FEATURE_SNAPSHOT);
        expect(mocks.restoreUndoHistory).toHaveBeenCalledOnce();
        expect(mocks.undoHistory).toBe(preSwitchSnapshot);
    });

    it('rejects when the target branch does not exist', async () => {
        await expect(switchBranch('ghost')).rejects.toThrow(/Branch not found/);
    });
});
