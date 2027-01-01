import { change, getLastLocalChange, init, save } from '@automerge/automerge';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';

import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { resetActionReplayAuthority } from '#/modules/Command/useCases';

import { DOC_PREFIX_ROOT } from '../../models/CrdtDocumentTypes';
import { holdBranchStateLock, settleBranchStateLocks } from '../../repositories/__tests__/branchStateHarness';
import { isNewerDocumentVersionError } from '../isNewerDocumentVersionError';
import { loadCrdtProject } from '../loadCrdtProject';

type TestPersistenceSnapshot = {
    authority: { epoch: string; revision: number; rootLineage: string };
    bundle: Map<string, Uint8Array> | null;
};

const mocks = vi.hoisted(() => ({
    loadAll:
        vi.fn<
            (input: {
                bundle: Map<string, Uint8Array>;
                shouldCommit?: () => boolean;
                onInstalled?: (headsByDoc: Map<string, string[]>) => void;
                preservesLivePlayback?: boolean;
                preservedRoot?: unknown;
            }) => Promise<boolean>
        >(),
    loadPersistenceSnapshotFromIdb: vi.fn<() => Promise<TestPersistenceSnapshot | null>>(),
    adoptSnapshot: vi.fn<(snapshot: TestPersistenceSnapshot) => void>(),
    adoptInstalledSnapshot:
        vi.fn<(input: { snapshot: TestPersistenceSnapshot; durableHeadsByDoc?: Map<string, string[]> }) => void>(),
    getDoc: vi.fn<(docId: string) => unknown>(),
    replaceDoc: vi.fn<(docId: string, doc: unknown) => void>(),
}));

vi.mock('../../repositories/automergeRepository', () => ({
    automergeRepository: {
        loadAll: mocks.loadAll,
        getDoc: mocks.getDoc,
        replaceDoc: mocks.replaceDoc,
    },
}));
vi.mock('../../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb', () => ({
    loadPersistenceSnapshotFromIdb: mocks.loadPersistenceSnapshotFromIdb,
}));
vi.mock('#/modules/Command/useCases', () => ({ resetActionReplayAuthority: vi.fn(), executeUserAppAction: vi.fn() }));
vi.mock('../runCrdtPersistenceLoad', () => ({
    runCrdtPersistenceLoad: vi.fn(
        async (
            operation: (input: {
                shouldCommit: () => boolean;
                adoptInstalledSnapshot: (input: {
                    snapshot: TestPersistenceSnapshot;
                    durableHeadsByDoc?: Map<string, string[]>;
                }) => void;
            }) => Promise<{ loaded: boolean; snapshot: TestPersistenceSnapshot | null }>
        ) => {
            const result = await operation({
                shouldCommit: () => true,
                adoptInstalledSnapshot: mocks.adoptInstalledSnapshot,
            });
            if (result.snapshot) {
                mocks.adoptSnapshot(result.snapshot);
            }
            return result.loaded;
        }
    ),
}));

describe('loadCrdtProject', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.loadAll.mockImplementation(async ({ onInstalled }) => {
            onInstalled?.(new Map());
            return true;
        });
        mocks.loadPersistenceSnapshotFromIdb.mockResolvedValue({
            authority: { epoch: 'test-project', revision: 1, rootLineage: 'main' },
            bundle: null,
        });
    });

    it('should load from IDB and update the repository', async () => {
        const mockBundle = new Map<string, Uint8Array>();
        const headsByDoc = new Map<string, string[]>([['root', ['head-1']]]);
        mocks.loadPersistenceSnapshotFromIdb.mockResolvedValue({
            authority: { epoch: 'test-project', revision: 1, rootLineage: 'main' },
            bundle: mockBundle,
        });
        let replayResetBeforeInstall: number | undefined;
        let adoptCalledBeforeReset: number | undefined;
        mocks.loadAll.mockImplementationOnce(async ({ onInstalled }) => {
            replayResetBeforeInstall = vi.mocked(resetActionReplayAuthority).mock.calls.length;
            vi.mocked(resetActionReplayAuthority).mockImplementationOnce(() => {
                adoptCalledBeforeReset = mocks.adoptInstalledSnapshot.mock.calls.length;
            });
            onInstalled?.(headsByDoc);
            return true;
        });

        const result = await loadCrdtProject();

        expect(result).toBe(true);
        const loadInput = mocks.loadAll.mock.calls[0]?.[0];
        expect(loadInput?.bundle).toBe(mockBundle);
        expect(loadInput?.shouldCommit).toEqual(expect.any(Function));
        expect(loadInput?.onInstalled).toEqual(expect.any(Function));
        expect(replayResetBeforeInstall).toBe(0);
        expect(adoptCalledBeforeReset).toBe(1);
        expect(mocks.adoptInstalledSnapshot).toHaveBeenCalledWith({
            snapshot: {
                authority: { epoch: 'test-project', revision: 1, rootLineage: 'main' },
                bundle: mockBundle,
            },
            durableHeadsByDoc: headsByDoc,
        });
        expect(resetActionReplayAuthority).toHaveBeenCalledTimes(1);
        expect(mocks.adoptSnapshot).toHaveBeenCalledWith({
            authority: { epoch: 'test-project', revision: 1, rootLineage: 'main' },
            bundle: mockBundle,
        });
    });

    it('binds live-playback preservation to the captured rollback root', async () => {
        const mockBundle = new Map<string, Uint8Array>();
        mocks.loadPersistenceSnapshotFromIdb.mockResolvedValue({
            authority: { epoch: 'test-project', revision: 1, rootLineage: 'main' },
            bundle: mockBundle,
        });
        const rollbackRoot = change(init<{ label: string }>(), (document) => {
            document.label = 'live';
        });
        mocks.loadAll.mockResolvedValueOnce(false);

        await expect(
            loadCrdtProject({
                rollbackLocalRoot: { branchId: 'main', doc: rollbackRoot },
                preservesLivePlayback: true,
            })
        ).resolves.toBe(false);

        const loadInput = mocks.loadAll.mock.calls[0]?.[0];
        expect(loadInput?.preservesLivePlayback).toBe(true);
        expect(loadInput?.preservedRoot).toBe(rollbackRoot);
    });

    it('does not preserve live playback when the stored root belongs to another branch', async () => {
        const mockBundle = new Map<string, Uint8Array>();
        mocks.loadPersistenceSnapshotFromIdb.mockResolvedValue({
            authority: { epoch: 'test-project', revision: 1, rootLineage: 'feature' },
            bundle: mockBundle,
        });
        const rollbackRoot = change(init<{ label: string }>(), (document) => {
            document.label = 'live';
        });
        mocks.loadAll.mockResolvedValueOnce(false);

        await expect(
            loadCrdtProject({
                rollbackLocalRoot: { branchId: 'main', doc: rollbackRoot },
                preservesLivePlayback: true,
            })
        ).resolves.toBe(false);

        const loadInput = mocks.loadAll.mock.calls[0]?.[0];
        expect(loadInput?.preservesLivePlayback).toBe(false);
        expect(loadInput?.preservedRoot).toBeUndefined();
    });

    it('returns absence from one empty persistence read without committing', async () => {
        mocks.loadPersistenceSnapshotFromIdb.mockResolvedValue(null);

        await expect(loadCrdtProject()).resolves.toBe(false);

        expect(mocks.loadAll).not.toHaveBeenCalled();
        expect(mocks.adoptInstalledSnapshot).not.toHaveBeenCalled();
        expect(mocks.adoptSnapshot).not.toHaveBeenCalled();
        expect(resetActionReplayAuthority).not.toHaveBeenCalled();
    });

    it('preserves replay authority when persistence snapshot has no bundle', async () => {
        await expect(loadCrdtProject()).resolves.toBe(false);

        expect(mocks.loadAll).not.toHaveBeenCalled();
        expect(mocks.adoptInstalledSnapshot).not.toHaveBeenCalled();
        expect(resetActionReplayAuthority).not.toHaveBeenCalled();
    });

    it('does not adopt empty persistence authority after commit is superseded', async () => {
        const shouldCommit = vi.fn(() => false);

        await expect(loadCrdtProject({ shouldCommit })).resolves.toBe(false);

        expect(mocks.loadAll).not.toHaveBeenCalled();
        expect(mocks.adoptInstalledSnapshot).not.toHaveBeenCalled();
        expect(mocks.adoptSnapshot).not.toHaveBeenCalled();
        expect(resetActionReplayAuthority).not.toHaveBeenCalled();
    });

    it('does not restore branch state when repository commit is canceled', async () => {
        mocks.loadPersistenceSnapshotFromIdb.mockResolvedValue({
            authority: { epoch: 'test-project', revision: 1, rootLineage: 'main' },
            bundle: new Map<string, Uint8Array>(),
        });
        mocks.loadAll.mockResolvedValue(false);

        const result = await loadCrdtProject();

        expect(result).toBe(false);
        const loadInput = mocks.loadAll.mock.calls[0]?.[0];
        expect(loadInput?.bundle).toBeInstanceOf(Map);
        expect(loadInput?.shouldCommit?.()).toBe(true);
        expect(mocks.adoptInstalledSnapshot).not.toHaveBeenCalled();
        expect(mocks.adoptSnapshot).not.toHaveBeenCalled();
        expect(resetActionReplayAuthority).not.toHaveBeenCalled();
    });

    it('does not restore branch state when authority is revoked after repository commit', async () => {
        let shouldCommit = true;
        mocks.loadPersistenceSnapshotFromIdb.mockResolvedValue({
            authority: { epoch: 'test-project', revision: 1, rootLineage: 'main' },
            bundle: new Map<string, Uint8Array>(),
        });
        mocks.loadAll.mockImplementationOnce(() => {
            shouldCommit = false;
            return Promise.resolve(true);
        });

        const result = await loadCrdtProject({ shouldCommit: () => shouldCommit });

        expect(result).toBe(false);
    });

    /**
     * The branch list an abandoned collaboration session projected is still the
     * durable one until the boot recovery puts the pre-session backup back. A
     * load that resolves the root's branch before that has happened attributes
     * the root to the session's list.
     */
    describe('while the boot branch recovery is still pending', () => {
        const mainBranch = {
            branchId: 'main',
            name: 'Main',
            rootDocId: DOC_PREFIX_ROOT,
            sourceBranchId: null,
            createdAt: 100,
            createdFromHeads: [],
            note: '',
        };
        const projectedBranch = { ...mainBranch, branchId: 'projected', name: 'Projected' };
        const restoredBranch = { ...mainBranch, branchId: 'restored', name: 'Restored' };
        const sessionProjectedList = {
            branches: [mainBranch, { ...projectedBranch, rootDocId: 'branch_projected', sourceBranchId: 'main' }],
            activeBranchId: 'projected',
        };
        const preSessionList = {
            branches: [mainBranch, { ...restoredBranch, rootDocId: 'branch_restored', sourceBranchId: 'main' }],
            activeBranchId: 'restored',
        };
        const sessionRoot = change(init<Record<string, unknown>>(), (document) => {
            document.project = 'session';
        });
        const restoredSnapshot = change(init<Record<string, unknown>>(), (document) => {
            document.project = 'restored';
        });

        afterEach(() => {
            vi.unstubAllGlobals();
            window.localStorage.clear();
        });

        it("attributes the root against the recovered list, not the session's", async () => {
            window.localStorage.clear();
            window.localStorage.setItem(
                'sourdaw-branch-state',
                JSON.stringify({
                    version: 1,
                    revision: 5,
                    current: sessionProjectedList,
                    // The instance that began this session is gone, so its
                    // lifetime lock is free and the boot may restore the backup.
                    session: { owner: 'gone-owner', backup: preSessionList, baseRevision: 5, sequence: 1 },
                })
            );
            const manager = createControlledLockManager();
            vi.stubGlobal('navigator', { ...navigator, locks: manager.locks });
            mocks.getDoc.mockImplementation((docId) => {
                if (docId === DOC_PREFIX_ROOT) {
                    return sessionRoot;
                }
                return docId === 'branch_restored' ? restoredSnapshot : undefined;
            });

            vi.resetModules();
            const [{ branchStateAuthority }, { branchStore }, { loadCrdtProject: loadFreshGraph }] = await Promise.all([
                import('../../repositories/branchStateAuthority'),
                import('../../stores/branchStore'),
                import('../loadCrdtProject'),
            ]);

            // The recovery has to take the transaction lock to write the backup
            // back, and this holds it, so the boot stays pending for as long as
            // the test wants it to.
            const releaseTransactionLock = holdBranchStateLock(manager, 'sourdaw:branch-state');
            expect(branchStateAuthority.hydrateFromDurableState()).toBe('hydrated');
            expect(branchStore.value).toEqual(sessionProjectedList);
            const boot = branchStateAuthority.settleBoot();
            await settleBranchStateLocks();

            mocks.loadPersistenceSnapshotFromIdb.mockResolvedValue({
                // The session switched to its own branch before it was abandoned.
                authority: { epoch: 'test-project', revision: 1, rootLineage: 'projected' },
                bundle: new Map<string, Uint8Array>(),
            });
            // Released a macrotask out, so a load that does not wait for the
            // recovery attributes the root while the store still holds the
            // projected list.
            mocks.loadAll.mockImplementation(() => {
                setTimeout(releaseTransactionLock, 0);
                return Promise.resolve(true);
            });

            await expect(loadFreshGraph()).resolves.toBe(true);

            await expect(boot).resolves.toBe('restored');
            expect(branchStore.value).toMatchObject({ activeBranchId: 'projected' });
            expect(branchStore.value?.branches).toEqual([
                { ...mainBranch, rootDocId: 'branch_main' },
                preSessionList.branches[1],
                expect.objectContaining({ branchId: 'projected', name: 'Recovered branch' }),
            ]);
            expect(mocks.replaceDoc).not.toHaveBeenCalled();
        });
    });

    it('rejects a stored root document above maxSupportedDocumentVersion before loading into the repository', async () => {
        const futureRoot = change(init<Record<string, unknown>>(), (document) => {
            document.version = 4;
        });
        const bundle = new Map<string, Uint8Array>([[DOC_PREFIX_ROOT, save(futureRoot)]]);
        mocks.loadPersistenceSnapshotFromIdb.mockResolvedValue({
            authority: { epoch: 'test-project', revision: 1, rootLineage: 'main' },
            bundle,
        });

        let thrown: unknown;
        try {
            await loadCrdtProject({ maxSupportedDocumentVersion: 3 });
        } catch (error) {
            thrown = error;
        }

        expect(isNewerDocumentVersionError(thrown)).toBe(true);
        expect(mocks.loadAll).not.toHaveBeenCalled();
        expect(mocks.adoptInstalledSnapshot).not.toHaveBeenCalled();
    });

    it('rejects a stored root whose incremental chunk upgrades version above maxSupportedDocumentVersion', async () => {
        const v3Root = change(init<Record<string, unknown>>(), (document) => {
            document.version = 3;
        });
        const v4Root = change(v3Root, (document) => {
            document.version = 4;
        });
        const incremental = getLastLocalChange(v4Root);
        if (!incremental) {
            throw new Error('Expected incremental change');
        }
        const bundle = new Map<string, Uint8Array>([
            [DOC_PREFIX_ROOT, save(v3Root)],
            [`${DOC_PREFIX_ROOT}:incremental:1719000000000-0`, incremental],
        ]);
        mocks.loadPersistenceSnapshotFromIdb.mockResolvedValue({
            authority: { epoch: 'test-project', revision: 1, rootLineage: 'main' },
            bundle,
        });

        let thrown: unknown;
        try {
            await loadCrdtProject({ maxSupportedDocumentVersion: 3 });
        } catch (error) {
            thrown = error;
        }

        expect(isNewerDocumentVersionError(thrown)).toBe(true);
        expect(mocks.loadAll).not.toHaveBeenCalled();
    });

    it('loads normally when stored root version equals maxSupportedDocumentVersion', async () => {
        const v3Root = change(init<Record<string, unknown>>(), (document) => {
            document.version = 3;
        });
        const bundle = new Map<string, Uint8Array>([[DOC_PREFIX_ROOT, save(v3Root)]]);
        mocks.loadPersistenceSnapshotFromIdb.mockResolvedValue({
            authority: { epoch: 'test-project', revision: 1, rootLineage: 'main' },
            bundle,
        });

        await expect(loadCrdtProject({ maxSupportedDocumentVersion: 3 })).resolves.toBe(true);
        expect(mocks.loadAll).toHaveBeenCalledOnce();
    });

    it('falls through to normal corrupt handling without NewerDocumentVersionError when root bytes are corrupt', async () => {
        const bundle = new Map<string, Uint8Array>([[DOC_PREFIX_ROOT, new Uint8Array([1, 2, 3, 4])]]);
        mocks.loadPersistenceSnapshotFromIdb.mockResolvedValue({
            authority: { epoch: 'test-project', revision: 1, rootLineage: 'main' },
            bundle,
        });
        const corruptLoadError = new Error('corrupt automerge bytes');
        mocks.loadAll.mockRejectedValueOnce(corruptLoadError);

        let thrown: unknown;
        try {
            await loadCrdtProject({ maxSupportedDocumentVersion: 3 });
        } catch (error) {
            thrown = error;
        }

        expect(thrown).toBe(corruptLoadError);
        expect(isNewerDocumentVersionError(thrown)).toBe(false);
    });
});
