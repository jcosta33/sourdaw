import { change, init, load, save } from '@automerge/automerge';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';

vi.mock('#/utils/HMR/createHmrPersistentState', () => ({
    createHmrPersistentState: <State>(_key: string, factory: () => State): State => factory(),
}));
vi.mock('../projection/projectProjection', () => ({ projectCrdtToStores: vi.fn() }));
const { notifyUser } = vi.hoisted(() => ({ notifyUser: vi.fn() }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser }));

type ProjectRoot = { label: string; count?: number };

async function openPage() {
    vi.resetModules();
    const locks = createControlledLockManager().locks;
    vi.stubGlobal('navigator', { ...navigator, locks });
    const { fillCrdtDocumentRegisteredPorts } = await import('../../__tests__/fillRegisteredPorts');
    const { openDatabase, STORE_NAME } = await import('../../repositories/crdtPersistence/helpers');
    const { encodePersistenceAuthority } =
        await import('../../repositories/crdtPersistence/encodePersistenceAuthority');
    const { PERSISTENCE_AUTHORITY_KEY } = await import('../../repositories/crdtPersistence/persistenceAuthorityModel');
    const { automergeRepository } = await import('../../repositories/automergeRepository');
    const { branchStateAuthority } = await import('../../repositories/branchStateAuthority');
    const { branchStore, MAIN_BRANCH_ID } = await import('../../stores/branchStore');
    const { unreadableStoredDocumentsStore } = await import('../../stores/unreadableStoredDocumentsStore');
    const { branchSwitchTransport } = await import('../crdtBranching/branchSwitchTransport');
    const { forkProjectBranch } = await import('../crdtBranching/forkProjectBranch');
    const { switchBranch } = await import('../crdtBranching/switchBranch');
    const { mergeBranch } = await import('../crdtBranching/mergeBranch');
    const { deleteBranch } = await import('../crdtBranching/deleteBranch');
    const { decideLoadedRootOwner } = await import('../reconcileLoadedRootBranch/decideLoadedRootOwner');
    const { dropUnreadableStoredDocument } = await import('../dropUnreadableStoredDocument');
    const { resetCrdtProjectAuthority } = await import('../resetCrdtProjectAuthority');
    const { compactProject } = await import('../compactProject');
    const { loadCrdtProject } = await import('../loadCrdtProject');
    const { persistCrdtProject } = await import('../persistCrdtProject');

    const transportStop = vi.fn(() => Promise.resolve());
    fillCrdtDocumentRegisteredPorts();
    branchSwitchTransport.configure({
        isIdle: () => true,
        stop: transportStop,
        hasActiveRecording: () => false,
        stopRecording: () => Promise.resolve(),
    });
    branchStateAuthority.hydrateFromDurableState();
    await branchStateAuthority.settleBoot();

    async function database(): Promise<IDBDatabase> {
        const opened = await openDatabase();
        if (!opened) {
            throw new Error('Expected IndexedDB');
        }
        return opened;
    }

    async function readRawStore(): Promise<Map<string, unknown>> {
        const opened = await database();
        return new Promise((resolve, reject) => {
            const tx = opened.transaction(STORE_NAME, 'readonly');
            const store = tx.objectStore(STORE_NAME);
            const keysReq = store.getAllKeys();
            const valsReq = store.getAll();
            tx.oncomplete = () => {
                const map = new Map<string, unknown>();
                const keys = keysReq.result as string[];
                const vals = valsReq.result as unknown[];
                for (let index = 0; index < keys.length; index++) {
                    map.set(keys[index]!, vals[index]);
                }
                resolve(map);
            };
            tx.onerror = () => reject(tx.error ?? new Error('IDB read failed'));
        });
    }

    async function writeRawRecords(write: (store: IDBObjectStore) => void): Promise<void> {
        const opened = await database();
        await new Promise<void>((resolve, reject) => {
            const tx = opened.transaction(STORE_NAME, 'readwrite');
            write(tx.objectStore(STORE_NAME));
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error ?? new Error('IDB write failed'));
        });
    }

    async function seedProjectWithBranch({
        branchId = 'feat-1',
        branchName = 'Feature One',
        rootLabel = 'Main Song',
    } = {}) {
        const rootDoc = change(init<ProjectRoot>('aaaaaaaaaaaaaaaa'), (draft) => {
            draft.label = rootLabel;
            draft.count = 1;
        });
        const branchDoc = change(init<ProjectRoot>('bbbbbbbbbbbbbbbb'), (draft) => {
            draft.label = branchName;
        });
        const authority = { epoch: 'epoch-1', revision: 1, rootLineage: MAIN_BRANCH_ID };
        await writeRawRecords((store) => {
            store.clear();
            store.put(save(rootDoc), 'root');
            store.put(encodePersistenceAuthority(authority), PERSISTENCE_AUTHORITY_KEY);
        });
        const committed = await branchStateAuthority.commit({
            expectedRevision: branchStateAuthority.captureRevision(),
            next: {
                activeBranchId: MAIN_BRANCH_ID,
                branches: [
                    {
                        branchId: MAIN_BRANCH_ID,
                        name: 'Main',
                        rootDocId: 'root',
                        sourceBranchId: null,
                        createdAt: 1,
                        createdFromHeads: [],
                        note: '',
                    },
                    {
                        branchId,
                        name: branchName,
                        rootDocId: `branch_${branchId}`,
                        sourceBranchId: MAIN_BRANCH_ID,
                        createdAt: 2,
                        createdFromHeads: [],
                        note: '',
                    },
                ],
            },
        });
        if (committed.status === 'refused') {
            throw new Error(`Expected branch commit to succeed: ${committed.reason}`);
        }
        return { rootBytes: save(rootDoc), branchBytes: save(branchDoc), authority, branchId, branchName };
    }

    async function waitForCompact(predicate: (raw: Map<string, unknown>) => boolean): Promise<Map<string, unknown>> {
        let latest = await readRawStore();
        await vi.waitFor(async () => {
            latest = await readRawStore();
            expect(predicate(latest)).toBe(true);
        });
        return latest;
    }

    return {
        automergeRepository,
        branchStateAuthority,
        branchStore,
        unreadableStoredDocumentsStore,
        MAIN_BRANCH_ID,
        encodePersistenceAuthority,
        PERSISTENCE_AUTHORITY_KEY,
        transportStop,
        loadCrdtProject,
        persistCrdtProject,
        compactProject,
        forkProjectBranch,
        switchBranch,
        mergeBranch,
        deleteBranch,
        decideLoadedRootOwner,
        dropUnreadableStoredDocument,
        resetCrdtProjectAuthority,
        readRawStore,
        writeRawRecords,
        seedProjectWithBranch,
        waitForCompact,
    };
}

describe('unreadable stored branch integration', () => {
    // The first import of the module graph is transform work, not case behavior.
    beforeAll(async () => {
        vi.stubGlobal(
            'Worker',
            vi.fn(() => {
                throw new Error('use sync fallback in integration test');
            })
        );
        await import('../loadCrdtProject');
        await import('../crdtBranching/switchBranch');
    }, 30_000);

    beforeEach(() => {
        notifyUser.mockClear();
        vi.stubGlobal('indexedDB', new IDBFactory());
        localStorage.clear();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.stubGlobal(
            'Worker',
            vi.fn(() => {
                throw new Error('use sync fallback in integration test');
            })
        );
    });

    it.each([
        {
            name: 'corrupt bytes on branch_<id>',
            damage: (store: IDBObjectStore, branchId: string) => {
                store.put(new Uint8Array([0xff, 0x00, 0xfe]), `branch_${branchId}`);
            },
            expectedReason: 'corrupt-document',
        },
        {
            name: 'non-Uint8Array value on branch_<id>',
            damage: (store: IDBObjectStore, branchId: string) => {
                store.put({ invalid: 'object' }, `branch_${branchId}`);
            },
            expectedReason: 'invalid-record-value',
        },
        {
            name: 'orphan branch_<id>:incremental:1-0 without base',
            damage: (store: IDBObjectStore, branchId: string) => {
                store.put(new Uint8Array([1, 2, 3]), `branch_${branchId}:incremental:1-0`);
            },
            expectedReason: 'orphan-incremental',
        },
        {
            name: 'valid branch_<id> with corrupt incremental chunk',
            damage: (store: IDBObjectStore, branchId: string, branchBytes: Uint8Array) => {
                store.put(branchBytes, `branch_${branchId}`);
                store.put(new Uint8Array([0xde, 0xad, 0xbe]), `branch_${branchId}:incremental:1-0`);
            },
            expectedReason: 'corrupt-document',
        },
    ])('opens readable root and notifies user when stored branch has $name', async ({ damage, expectedReason }) => {
        const page = await openPage();
        const seeded = await page.seedProjectWithBranch();
        await page.writeRawRecords((store) => damage(store, seeded.branchId, seeded.branchBytes));

        await expect(page.loadCrdtProject()).resolves.toBe(true);

        expect(page.automergeRepository.getDoc<ProjectRoot>('root')?.label).toBe('Main Song');
        expect(page.automergeRepository.hasDoc(`branch_${seeded.branchId}`)).toBe(false);
        expect(page.unreadableStoredDocumentsStore.value).toEqual([
            expect.objectContaining({ docId: `branch_${seeded.branchId}`, reason: expectedReason }),
        ]);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining(`"${seeded.branchName}"`), 'warning');
    });

    it('preserves damaged records across incremental saves, compaction, and forks', async () => {
        const page = await openPage();
        const seeded = await page.seedProjectWithBranch();
        const damagedBytes = new Uint8Array([9, 8, 7, 6]);
        await page.writeRawRecords((store) => {
            store.put(damagedBytes, `branch_${seeded.branchId}`);
        });

        await expect(page.loadCrdtProject()).resolves.toBe(true);

        page.automergeRepository.changeDoc<ProjectRoot>('root', (draft) => {
            draft.count = 2;
        });
        await page.persistCrdtProject();
        await page.compactProject();
        await page.forkProjectBranch('Forked');
        await page.compactProject();

        const raw = await page.readRawStore();
        expect(new Uint8Array(raw.get(`branch_${seeded.branchId}`) as Uint8Array)).toEqual(damagedBytes);
    });

    it('handles CAS conflicts with unreadable records and does not resurrect records deleted by another tab', async () => {
        const page = await openPage();
        const seeded = await page.seedProjectWithBranch();
        const damagedBytes = new Uint8Array([4, 5, 6, 7]);
        await page.writeRawRecords((store) => {
            store.put(damagedBytes, `branch_${seeded.branchId}`);
        });
        await expect(page.loadCrdtProject()).resolves.toBe(true);

        // Simulate another tab updating root while keeping damaged branch record.
        const peerRoot = change(load<ProjectRoot>(seeded.rootBytes), (draft) => {
            draft.label = 'Peer Update';
        });
        await page.writeRawRecords((store) => {
            store.put(save(peerRoot), 'root');
            store.put(
                page.encodePersistenceAuthority({ ...seeded.authority, revision: seeded.authority.revision + 1 }),
                page.PERSISTENCE_AUTHORITY_KEY
            );
        });
        page.automergeRepository.changeDoc<ProjectRoot>('root', (draft) => {
            draft.count = 9;
        });
        await page.compactProject();

        const afterFirstConflict = await page.readRawStore();
        expect(new Uint8Array(afterFirstConflict.get(`branch_${seeded.branchId}`) as Uint8Array)).toEqual(damagedBytes);
        expect(page.automergeRepository.getDoc<ProjectRoot>('root')).toMatchObject({
            label: 'Peer Update',
            count: 9,
        });

        // Now simulate another tab deleting the damaged branch record.
        await page.writeRawRecords((store) => {
            store.delete(`branch_${seeded.branchId}`);
            store.put(
                page.encodePersistenceAuthority({ ...seeded.authority, revision: seeded.authority.revision + 10 }),
                page.PERSISTENCE_AUTHORITY_KEY
            );
        });
        page.automergeRepository.changeDoc<ProjectRoot>('root', (draft) => {
            draft.count = 10;
        });
        await page.compactProject();

        const afterDeleteConflict = await page.readRawStore();
        expect(afterDeleteConflict.has(`branch_${seeded.branchId}`)).toBe(false);
        expect(page.unreadableStoredDocumentsStore.value).toEqual([]);
    });

    it('rejects switchBranch and mergeBranch without stopping transport, and treats unreadable backing docs as snapshots', async () => {
        const page = await openPage();
        const seeded = await page.seedProjectWithBranch();
        await page.writeRawRecords((store) => {
            store.put(new Uint8Array([0xff, 0xee]), `branch_${seeded.branchId}`);
        });
        await expect(page.loadCrdtProject()).resolves.toBe(true);

        await expect(page.switchBranch(seeded.branchId)).rejects.toThrow(/could not be read from storage/);
        expect(page.transportStop).not.toHaveBeenCalled();
        await expect(page.mergeBranch(seeded.branchId)).rejects.toThrow(/could not be read from storage/);

        // Force a branch-list mismatch where the damaged branch is listed as having lineage,
        // and confirm decideLoadedRootOwner does not reuse it as an empty branch.
        const currentState = page.branchStore.value!;
        page.branchStore.set({
            ...currentState,
            activeBranchId: page.MAIN_BRANCH_ID,
        });
        const owner = page.decideLoadedRootOwner(seeded.branchId);
        expect(owner).not.toBe(seeded.branchId);
        expect(owner).not.toBeNull();
    });

    it('keeps damaged records on refused deleteBranch and removes them after committed deleteBranch + compaction', async () => {
        const page = await openPage();
        const seeded = await page.seedProjectWithBranch();
        const damagedBytes = new Uint8Array([11, 22, 33]);
        await page.writeRawRecords((store) => {
            store.put(damagedBytes, `branch_${seeded.branchId}`);
        });
        await expect(page.loadCrdtProject()).resolves.toBe(true);

        const commitSpy = vi
            .spyOn(page.branchStateAuthority, 'commit')
            .mockResolvedValueOnce({ status: 'refused', reason: 'conflict' });
        await expect(page.deleteBranch(seeded.branchId)).rejects.toThrow(/Branch deletion could not be persisted/);
        commitSpy.mockRestore();

        const rawAfterRefused = await page.readRawStore();
        expect(new Uint8Array(rawAfterRefused.get(`branch_${seeded.branchId}`) as Uint8Array)).toEqual(damagedBytes);
        expect(page.branchStore.value?.branches.some((b) => b.branchId === seeded.branchId)).toBe(true);

        await page.deleteBranch(seeded.branchId);
        const rawAfterDelete = await page.waitForCompact((raw) => !raw.has(`branch_${seeded.branchId}`));
        expect(rawAfterDelete.has(`branch_${seeded.branchId}`)).toBe(false);
        expect(page.unreadableStoredDocumentsStore.value).toEqual([]);
    });

    it.each([
        {
            name: 'corrupt root bytes',
            setup: (store: IDBObjectStore) => {
                store.clear();
                store.put(new Uint8Array([0xff, 0xfe]), 'root');
            },
        },
        {
            name: 'non-Uint8Array root value',
            setup: (store: IDBObjectStore) => {
                store.clear();
                store.put({ bad: true }, 'root');
            },
        },
        {
            name: 'orphan root incremental chunk',
            setup: (store: IDBObjectStore) => {
                store.clear();
                store.put(new Uint8Array([1, 2, 3]), 'root:incremental:1-0');
            },
        },
        {
            name: 'valid root with corrupt incremental chunk',
            setup: (store: IDBObjectStore) => {
                store.clear();
                const root = change(init<ProjectRoot>('cccccccccccccccc'), (draft) => {
                    draft.label = 'Valid Root';
                });
                store.put(save(root), 'root');
                store.put(new Uint8Array([0xde, 0xad, 0xbe]), 'root:incremental:1-0');
            },
        },
        {
            name: 'unreadable non-root record with missing root',
            setup: (store: IDBObjectStore) => {
                store.clear();
                store.put({ bad: true }, 'branch_lonely');
            },
        },
        {
            name: 'corrupt-bytes non-root record with missing root',
            setup: (store: IDBObjectStore) => {
                store.clear();
                store.put(new Uint8Array([0xff, 0x00, 0xfe]), 'branch_lonely');
            },
        },
    ])('still fails safely without mutating IDB for $name', async ({ setup }) => {
        const page = await openPage();
        await page.writeRawRecords(setup);
        const before = await page.readRawStore();

        await expect(page.loadCrdtProject()).rejects.toThrow();

        const after = await page.readRawStore();
        expect(Array.from(after.entries())).toEqual(Array.from(before.entries()));
    });

    it.each([
        {
            name: 'non-Uint8Array value',
            damage: (store: IDBObjectStore, branchId: string) => {
                const value = { broken: true };
                store.put(value, `branch_${branchId}`);
                return (raw: Map<string, unknown>) => expect(raw.get(`branch_${branchId}`)).toEqual(value);
            },
        },
        {
            name: 'orphan incremental chunk',
            damage: (store: IDBObjectStore, branchId: string) => {
                const orphan = new Uint8Array([1, 2, 3]);
                store.put(orphan, `branch_${branchId}:incremental:1-0`);
                return (raw: Map<string, unknown>) =>
                    expect(new Uint8Array(raw.get(`branch_${branchId}:incremental:1-0`) as Uint8Array)).toEqual(orphan);
            },
        },
        {
            name: 'valid base with corrupt incremental chunk',
            damage: (store: IDBObjectStore, branchId: string, branchBytes: Uint8Array) => {
                const badChunk = new Uint8Array([0xde, 0xad, 0xbe]);
                store.put(branchBytes, `branch_${branchId}`);
                store.put(badChunk, `branch_${branchId}:incremental:1-0`);
                return (raw: Map<string, unknown>) => {
                    expect(new Uint8Array(raw.get(`branch_${branchId}`) as Uint8Array)).toEqual(branchBytes);
                    expect(new Uint8Array(raw.get(`branch_${branchId}:incremental:1-0`) as Uint8Array)).toEqual(
                        badChunk
                    );
                };
            },
        },
    ])('preserves $name across full compactProject() end-to-end', async ({ damage }) => {
        const page = await openPage();
        const seeded = await page.seedProjectWithBranch();
        let assertPreserved!: (raw: Map<string, unknown>) => void;
        await page.writeRawRecords((store) => {
            assertPreserved = damage(store, seeded.branchId, seeded.branchBytes);
        });

        await expect(page.loadCrdtProject()).resolves.toBe(true);
        page.automergeRepository.changeDoc<ProjectRoot>('root', (draft) => {
            draft.count = 42;
        });
        await page.compactProject();

        assertPreserved(await page.readRawStore());
    });

    it('preserves damaged non-root branch across boot action-history sanitization and root-owner relabeling', async () => {
        const page = await openPage();
        const seeded = await page.seedProjectWithBranch();
        const legacyRoot = change(
            init<
                ProjectRoot & {
                    actionHistory: {
                        entries: Array<{
                            id: string;
                            label: string;
                            actionKind: string;
                            source: 'manual';
                            timestamp: number;
                            reverted: boolean;
                            action?: { type: string };
                            inverseAction?: { type: string };
                        }>;
                    };
                }
            >('cccccccccccccccc'),
            (draft) => {
                draft.label = 'Legacy Root';
                draft.actionHistory = {
                    entries: [
                        {
                            id: 'h1',
                            label: 'Edit',
                            actionKind: 'setTempo',
                            source: 'manual',
                            timestamp: 1,
                            reverted: false,
                            action: { type: 'setTempo' },
                            inverseAction: { type: 'setTempo' },
                        },
                    ],
                };
            }
        );
        const damagedBytes = new Uint8Array([0xfe, 0xed, 0xfa, 0xce]);
        await page.writeRawRecords((store) => {
            store.put(save(legacyRoot), 'root');
            store.put(damagedBytes, `branch_${seeded.branchId}`);
            // Force a root-owner mismatch so relabeling writes a full snapshot too.
            store.put(
                page.encodePersistenceAuthority({
                    epoch: seeded.authority.epoch,
                    revision: seeded.authority.revision,
                    rootLineage: 'unlisted-lineage',
                }),
                page.PERSISTENCE_AUTHORITY_KEY
            );
        });

        await expect(page.loadCrdtProject()).resolves.toBe(true);

        const raw = await page.readRawStore();
        expect(new Uint8Array(raw.get(`branch_${seeded.branchId}`) as Uint8Array)).toEqual(damagedBytes);
        const reloadedRoot = load<{ actionHistory: { entries: Array<{ action?: unknown }> } }>(
            new Uint8Array(raw.get('root') as Uint8Array)
        );
        expect(reloadedRoot.actionHistory.entries[0]?.action).toBeUndefined();
    });

    it('removes a deleted unreadable branch even when a peer causes a pre-compaction CAS conflict', async () => {
        const page = await openPage();
        const seeded = await page.seedProjectWithBranch();
        const damagedBytes = new Uint8Array([1, 3, 5, 7]);
        await page.writeRawRecords((store) => {
            store.put(damagedBytes, `branch_${seeded.branchId}`);
        });
        await expect(page.loadCrdtProject()).resolves.toBe(true);

        // Force deleteBranch's fire-and-forget compaction to fail once so the
        // branch deletion commits in the list while damaged bytes remain in IDB.
        let storeProto!: { clear: () => void };
        await page.writeRawRecords((store) => {
            storeProto = Object.getPrototypeOf(store) as { clear: () => void };
        });
        const clearSpy = vi.spyOn(storeProto, 'clear').mockImplementationOnce(() => {
            throw new DOMException('Simulated full storage', 'QuotaExceededError');
        });
        await page.deleteBranch(seeded.branchId);
        await vi.waitFor(() => expect(clearSpy).toHaveBeenCalledTimes(1));
        clearSpy.mockRestore();

        const peerRoot = change(load<ProjectRoot>(seeded.rootBytes), (draft) => {
            draft.label = 'Peer During Delete';
        });
        await page.writeRawRecords((store) => {
            store.put(save(peerRoot), 'root');
            store.put(
                page.encodePersistenceAuthority({ ...seeded.authority, revision: seeded.authority.revision + 1 }),
                page.PERSISTENCE_AUTHORITY_KEY
            );
        });

        await page.compactProject();

        const rawAfter = await page.readRawStore();
        expect(rawAfter.has(`branch_${seeded.branchId}`)).toBe(false);
        expect(page.unreadableStoredDocumentsStore.value).toEqual([]);
        expect(page.automergeRepository.getDoc<ProjectRoot>('root')?.label).toBe('Peer During Delete');
    });

    it('does not mutate unreadableStoredDocumentsStore when incremental conflict throws membership error', async () => {
        const page = await openPage();
        const seeded = await page.seedProjectWithBranch();
        const damagedBytes = new Uint8Array([9, 9, 9]);
        await page.writeRawRecords((store) => {
            store.put(damagedBytes, `branch_${seeded.branchId}`);
        });
        await expect(page.loadCrdtProject()).resolves.toBe(true);
        const beforeEntries = page.unreadableStoredDocumentsStore.value ?? [];
        const beforeStore = Array.from(beforeEntries);
        expect(beforeStore).toHaveLength(1);

        // Peer adds a valid new branch AND deletes the damaged branch in storage.
        const peerBranch = change(init<ProjectRoot>('dddddddddddddddd'), (draft) => {
            draft.label = 'Peer Valid Branch';
        });
        await page.writeRawRecords((store) => {
            store.delete(`branch_${seeded.branchId}`);
            store.put(save(peerBranch), 'branch_peer_valid');
            store.put(
                page.encodePersistenceAuthority({ ...seeded.authority, revision: seeded.authority.revision + 5 }),
                page.PERSISTENCE_AUTHORITY_KEY
            );
        });

        page.automergeRepository.changeDoc<ProjectRoot>('root', (draft) => {
            draft.count = 77;
        });

        await expect(page.persistCrdtProject()).rejects.toThrow(/membership/i);
        expect(page.unreadableStoredDocumentsStore.value).toEqual(beforeStore);
    });

    it('reloads cleanly during failed-transition rollback when target branch has corrupt bytes', async () => {
        const page = await openPage();
        const seeded = await page.seedProjectWithBranch();
        const corruptTargetBytes = new Uint8Array([0xba, 0xad, 0xf0, 0x0d]);
        const localRoot = change(load<ProjectRoot>(seeded.rootBytes), (draft) => {
            draft.count = 123;
        });
        const peerRoot = change(init<ProjectRoot>('eeeeeeeeeeeeeeee'), (draft) => {
            draft.label = 'Other Tab Active';
        });
        await page.writeRawRecords((store) => {
            store.put(save(peerRoot), 'root');
            store.put(corruptTargetBytes, `branch_${seeded.branchId}`);
            store.put(
                page.encodePersistenceAuthority({
                    epoch: seeded.authority.epoch,
                    revision: seeded.authority.revision + 1,
                    rootLineage: 'other-tab-branch',
                }),
                page.PERSISTENCE_AUTHORITY_KEY
            );
        });

        await expect(
            page.loadCrdtProject({
                rollbackLocalRoot: {
                    branchId: seeded.branchId,
                    branchName: seeded.branchName,
                    doc: localRoot,
                },
            })
        ).resolves.toBe(true);

        const raw = await page.readRawStore();
        expect(new Uint8Array(raw.get(`branch_${seeded.branchId}`) as Uint8Array)).toEqual(corruptTargetBytes);
        expect(page.automergeRepository.hasDoc(`branch_${seeded.branchId}`)).toBe(false);
        expect(page.unreadableStoredDocumentsStore.value).toEqual([
            expect.objectContaining({ docId: `branch_${seeded.branchId}`, reason: 'corrupt-document' }),
        ]);
        // Recovery branch was registered & saved instead of overwriting the damaged record.
        const savedRecoveryKey = Array.from(raw.keys()).find(
            (key) => key.startsWith('branch_') && key !== `branch_${seeded.branchId}`
        );
        expect(savedRecoveryKey).toBeDefined();
    });

    it('keeps a mid-compaction unreadable branch deletion pending across commit and CAS conflict', async () => {
        const page = await openPage();
        const seeded = await page.seedProjectWithBranch();
        const damagedBytes = new Uint8Array([1, 2, 4, 8]);
        await page.writeRawRecords((store) => {
            store.put(damagedBytes, `branch_${seeded.branchId}`);
        });
        await expect(page.loadCrdtProject()).resolves.toBe(true);

        let storeProto!: { clear: () => void };
        await page.writeRawRecords((store) => {
            storeProto = Object.getPrototypeOf(store) as { clear: () => void };
        });
        const originalClear = storeProto.clear;
        const clearSpy = vi.spyOn(storeProto, 'clear').mockImplementationOnce(function (this: IDBObjectStore) {
            // Drop the unreadable branch while this compaction's saveAllToIdb is
            // already inside its IDB transaction with the pre-delete snapshot.
            page.dropUnreadableStoredDocument(`branch_${seeded.branchId}`);
            return originalClear.call(this);
        });
        await page.compactProject();
        expect(clearSpy).toHaveBeenCalledTimes(1);
        clearSpy.mockRestore();

        // The in-flight compaction wrote the pre-delete snapshot, so IDB still holds it.
        const rawAfterRace = await page.readRawStore();
        expect(new Uint8Array(rawAfterRace.get(`branch_${seeded.branchId}`) as Uint8Array)).toEqual(damagedBytes);

        // Simulate a peer updating root with a bumped revision while branch_bad is still in IDB.
        const peerRoot = change(load<ProjectRoot>(seeded.rootBytes), (draft) => {
            draft.label = 'Peer After Race';
        });
        await page.writeRawRecords((store) => {
            store.put(save(peerRoot), 'root');
            store.put(
                page.encodePersistenceAuthority({ ...seeded.authority, revision: seeded.authority.revision + 5 }),
                page.PERSISTENCE_AUTHORITY_KEY
            );
        });

        // Even persistCrdtProject() (incremental entry point) must observe key drift,
        // compact, resolve the CAS conflict without resurrecting branch_bad, and delete it.
        await page.persistCrdtProject();

        const rawAfterFollowUp = await page.readRawStore();
        expect(rawAfterFollowUp.has(`branch_${seeded.branchId}`)).toBe(false);
        expect(page.unreadableStoredDocumentsStore.value).toEqual([]);
        expect(page.automergeRepository.getDoc<ProjectRoot>('root')?.label).toBe('Peer After Race');
    });

    it('drops preserved unreadable records when a new project epoch replaces the project', async () => {
        const page = await openPage();
        const seeded = await page.seedProjectWithBranch();
        await page.writeRawRecords((store) => {
            store.put(new Uint8Array([5, 4, 3]), `branch_${seeded.branchId}`);
        });
        await expect(page.loadCrdtProject()).resolves.toBe(true);

        page.resetCrdtProjectAuthority('Fresh Project', undefined, {
            epoch: 'epoch-2',
            old: seeded.authority,
            branchState: {
                activeBranchId: page.MAIN_BRANCH_ID,
                branches: [
                    {
                        branchId: page.MAIN_BRANCH_ID,
                        name: 'Main',
                        rootDocId: 'root',
                        sourceBranchId: null,
                        createdAt: 1,
                        createdFromHeads: [],
                        note: '',
                    },
                ],
            },
        });
        await page.compactProject();

        const raw = await page.readRawStore();
        expect(raw.has(`branch_${seeded.branchId}`)).toBe(false);
        expect(page.unreadableStoredDocumentsStore.value).toEqual([]);
    });
});
