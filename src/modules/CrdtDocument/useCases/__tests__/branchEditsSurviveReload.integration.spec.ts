import { load } from '@automerge/automerge';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';

// Every module graph has to start with its own state, as every page load does.
vi.mock('#/utils/HMR/createHmrPersistentState', () => ({
    createHmrPersistentState: <State>(_key: string, factory: () => State): State => factory(),
}));
vi.mock('../projection/projectProjection', () => ({ projectCrdtToStores: vi.fn() }));

type Edits = Record<string, boolean>;
type HistoryEntry = {
    id: string;
    label: string;
    actionKind: string;
    source: string;
    timestamp: number;
    reverted: boolean;
    action?: { type: string };
    inverseAction?: { type: string };
};
type ProjectRoot = { edits: Edits; actionHistory?: { entries: HistoryEntry[] } };

type PageOptions = { locks?: Pick<LockManager, 'request'> };

/** A fresh module graph over the same IndexedDB and localStorage. */
async function openPage({ locks = createControlledLockManager().locks }: PageOptions = {}) {
    vi.resetModules();
    vi.stubGlobal('navigator', { ...navigator, locks });
    const { fillCrdtDocumentRegisteredPorts } = await import('../../__tests__/fillRegisteredPorts');
    const { openDatabase, STORE_NAME } = await import('../../repositories/crdtPersistence/helpers');
    const { loadPersistenceSnapshotFromIdb } =
        await import('../../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb');
    const { encodePersistenceAuthority } =
        await import('../../repositories/crdtPersistence/encodePersistenceAuthority');
    const { PERSISTENCE_AUTHORITY_KEY } = await import('../../repositories/crdtPersistence/persistenceAuthorityModel');
    const { saveAllToIdb } = await import('../../repositories/crdtPersistence/saveAllToIdb');
    const { automergeRepository } = await import('../../repositories/automergeRepository');
    const { branchStateAuthority } = await import('../../repositories/branchStateAuthority');
    const { branchStore } = await import('../../stores/branchStore');
    const { branchSwitchTransport } = await import('../crdtBranching/branchSwitchTransport');
    const { forkProjectBranch } = await import('../crdtBranching/forkProjectBranch');
    const { switchBranch } = await import('../crdtBranching/switchBranch');
    const { compactProject } = await import('../compactProject');
    const { loadCrdtProject } = await import('../loadCrdtProject');
    const { persistCrdtProject } = await import('../persistCrdtProject');

    fillCrdtDocumentRegisteredPorts();
    branchSwitchTransport.configure({ isIdle: () => true, stop: () => Promise.resolve() });
    branchStateAuthority.hydrateFromDurableState();
    await branchStateAuthority.settleBoot();

    function branchState() {
        const state = branchStore.value;
        if (!state) {
            throw new Error('Expected branch state');
        }
        return state;
    }

    async function readSnapshot() {
        const snapshot = await loadPersistenceSnapshotFromIdb();
        if (!snapshot?.bundle) {
            throw new Error('Expected a stored project');
        }
        return { authority: snapshot.authority, bundle: snapshot.bundle };
    }

    async function database() {
        const opened = await openDatabase();
        if (!opened) {
            throw new Error('Expected IndexedDB');
        }
        return opened;
    }

    /** Edit the stored records directly, as damage or an older build would leave them. */
    async function writeRecords(write: (store: IDBObjectStore) => void): Promise<void> {
        const opened = await database();
        await new Promise<void>((resolve, reject) => {
            const transaction = opened.transaction(STORE_NAME, 'readwrite');
            write(transaction.objectStore(STORE_NAME));
            transaction.oncomplete = () => resolve();
            transaction.onerror = () => reject(transaction.error ?? new Error('IDB write failed'));
        });
    }

    function docEdits(docId: string): Edits {
        const doc = automergeRepository.getDoc<ProjectRoot>(docId);
        if (!doc) {
            throw new Error(`Expected an installed document: ${docId}`);
        }
        return { ...doc.edits };
    }

    return {
        compactProject,
        forkProjectBranch,
        loadCrdtProject,
        persistCrdtProject,
        switchBranch,
        branchState,
        branchStateAuthority,
        readSnapshot,
        writeRecords,
        createProject(): void {
            automergeRepository.createProject('project');
            automergeRepository.changeDoc<ProjectRoot>('root', (root) => {
                root.edits = {};
            });
        },
        edit(name: string, docId = 'root'): void {
            automergeRepository.changeDoc<ProjectRoot>(docId, (root) => {
                root.edits[name] = true;
            });
        },
        remove(name: string): void {
            automergeRepository.changeDoc<ProjectRoot>('root', (root) => {
                delete root.edits[name];
            });
        },
        /** An action history that the load's sanitation has to rewrite. */
        addUnsanitizedHistory(): void {
            automergeRepository.changeDoc<ProjectRoot>('root', (root) => {
                root.actionHistory = {
                    entries: [
                        {
                            id: 'entry',
                            label: 'Set tempo',
                            actionKind: 'setTempo',
                            source: 'manual',
                            timestamp: 1,
                            reverted: false,
                            action: { type: 'setTempo' },
                            inverseAction: { type: 'setTempo' },
                        },
                    ],
                };
            });
        },
        edits: (): Edits => docEdits('root'),
        handle: (docId: string) => automergeRepository.getDoc(docId),
        async switchAndRead(branchId: string): Promise<Edits> {
            await switchBranch(branchId);
            return docEdits('root');
        },
        recoveredBranches() {
            return branchState().branches.filter(({ name }) => name === 'Recovered branch');
        },
        async storedLineage(): Promise<string> {
            const { authority } = await readSnapshot();
            return authority.rootLineage;
        },
        /** The stored root's content and lineage, decoded from a fresh full save. */
        async compactAndReadDisk(): Promise<{ lineage: string; edits: Edits }> {
            await compactProject();
            const { authority, bundle } = await readSnapshot();
            const bytes = bundle.get('root');
            if (!bytes) {
                throw new Error('Expected a stored root');
            }
            return { lineage: authority.rootLineage, edits: { ...load<ProjectRoot>(bytes).edits } };
        },
        async storeRootLineage(rootLineage: string): Promise<void> {
            const { bundle } = await readSnapshot();
            const saved = await saveAllToIdb(bundle, { nextRootLineage: rootLineage });
            expect(saved.status).toBe('committed');
        },
        async deleteStoredAuthority(): Promise<void> {
            await writeRecords((store) => store.delete(PERSISTENCE_AUTHORITY_KEY));
        },
        async storeVersionOneAuthority(): Promise<void> {
            const { authority } = await readSnapshot();
            const record = { version: 1, epoch: authority.epoch, revision: authority.revision };
            const bytes = new TextEncoder().encode(JSON.stringify(record));
            await writeRecords((store) => store.put(bytes, PERSISTENCE_AUTHORITY_KEY));
        },
        /** Make this page's next IndexedDB write fail, as a storage error would. */
        async failNextWrite(): Promise<void> {
            const opened = await database();
            const original = opened.transaction.bind(opened);
            const spy = vi.spyOn(opened, 'transaction').mockImplementation((...args) => {
                if (args[1] === 'readwrite') {
                    spy.mockRestore();
                    throw new DOMException('Storage is full', 'QuotaExceededError');
                }
                return original(...args);
            });
        },
        /**
         * Commit another writer's records just before each of this page's next
         * `times` writes, so that write is refused as stale.
         */
        async raceNextWrites({
            times,
            rootLineage,
            records = () => {},
        }: {
            times: number;
            rootLineage?: string;
            records?: (store: IDBObjectStore) => void;
        }): Promise<void> {
            const opened = await database();
            const { authority } = await readSnapshot();
            const original = opened.transaction.bind(opened);
            let raced = 0;
            vi.spyOn(opened, 'transaction').mockImplementation((...args) => {
                if (args[1] === 'readwrite' && raced < times) {
                    raced++;
                    const store = original(...args).objectStore(STORE_NAME);
                    records(store);
                    const newer = {
                        epoch: authority.epoch,
                        revision: authority.revision + raced,
                        rootLineage: rootLineage ?? authority.rootLineage,
                    };
                    store.put(encodePersistenceAuthority(newer), PERSISTENCE_AUTHORITY_KEY);
                }
                return original(...args);
            });
        },
        async storedRecords(): Promise<[string, number[]][]> {
            const opened = await database();
            return new Promise((resolve, reject) => {
                const transaction = opened.transaction(STORE_NAME, 'readonly');
                const keys = transaction.objectStore(STORE_NAME).getAllKeys();
                const values = transaction.objectStore(STORE_NAME).getAll();
                transaction.oncomplete = () => {
                    const bytes = values.result as Uint8Array[];
                    resolve(keys.result.map((key, index) => [String(key), Array.from(bytes[index] ?? [])]));
                };
                transaction.onerror = () => reject(transaction.error ?? new Error('IDB read failed'));
            });
        },
        async commitBranchList(next: ReturnType<typeof branchState>): Promise<void> {
            const committed = await branchStateAuthority.commit({
                expectedRevision: branchStateAuthority.captureRevision(),
                next,
            });
            expect(committed.status).toBe('committed');
        },
    };
}

type Page = Awaited<ReturnType<typeof openPage>>;

async function reloadPage(options?: PageOptions) {
    const page = await openPage(options);
    await expect(page.loadCrdtProject()).resolves.toBe(true);
    return page;
}

type ForkedProjectOptions = PageOptions & { prepare?: (page: Page) => void };

/** A durable project on a forked branch holding one edit made since the fork. */
async function saveEditOnForkedBranch({ prepare, ...options }: ForkedProjectOptions = {}) {
    const page = await openPage(options);
    page.createProject();
    page.edit('shared');
    prepare?.(page);
    await page.compactProject();
    const featureId = await page.forkProjectBranch('feature');
    page.edit('featureFirst');
    await page.persistCrdtProject();
    return { page, featureId };
}

/** The list names the fork while the stored root and lineage are Main's. */
async function crashBetweenListAndRoot() {
    const { page, featureId } = await saveEditOnForkedBranch();
    await page.switchBranch('main');
    page.edit('mainOnly');
    await page.persistCrdtProject();
    await page.commitBranchList({ ...page.branchState(), activeBranchId: featureId });
    return { page, featureId };
}

/** An ended collaboration session: the root is its branch's, the list is the one from before it. */
async function loseTheRootBranchFromTheList() {
    const { page, featureId } = await saveEditOnForkedBranch();
    const main = page.branchState().branches.filter(({ branchId }) => branchId === 'main');
    await page.commitBranchList({
        branches: main.map((branch) => ({ ...branch, rootDocId: 'root' })),
        activeBranchId: 'main',
    });
    return { recoveredId: featureId };
}

/** The list names a branch whose document never reached storage. */
async function listUnsavedFork(page: Page, branchId: string): Promise<void> {
    const state = page.branchState();
    const branches = state.branches.map((branch) =>
        branch.rootDocId === 'root' ? { ...branch, rootDocId: `branch_${branch.branchId}` } : branch
    );
    const unsaved = {
        branchId,
        name: branchId,
        rootDocId: `branch_${branchId}`,
        sourceBranchId: 'main',
        createdAt: 1,
        createdFromHeads: [],
        note: '',
    };
    await page.commitBranchList({ branches: [...branches, unsaved], activeBranchId: branchId });
}

function soleRecoveredBranch(page: Page): string {
    const [recovered, ...others] = page.recoveredBranches();
    if (!recovered || others.length > 0) {
        throw new Error(`Expected one recovered branch, found ${page.recoveredBranches().length}`);
    }
    expect(page.branchState().activeBranchId).toBe(recovered.branchId);
    return recovered.branchId;
}

/** Switch to each branch in turn, reloading after every switch. */
async function readEveryBranch(page: Page, branchIds: string[]): Promise<Edits[]> {
    let current = page;
    const contents: Edits[] = [];
    for (const branchId of branchIds) {
        await current.switchBranch(branchId);
        current = await reloadPage();
        expect(current.branchState().activeBranchId).toBe(branchId);
        contents.push(current.edits());
    }
    return contents;
}

describe('branch edits across a reload', () => {
    // The first import of the module graph is transform work, not case behavior.
    beforeAll(async () => {
        await import('../loadCrdtProject');
        await import('../crdtBranching/switchBranch');
    }, 30_000);

    beforeEach(() => {
        window.localStorage.clear();
        vi.stubGlobal('indexedDB', new IDBFactory());
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        window.localStorage.clear();
    });

    it('keeps an edit saved on the active fork, in memory and on disk', async () => {
        const { featureId } = await saveEditOnForkedBranch();

        const reloaded = await reloadPage();

        expect(reloaded.edits()).toEqual({ shared: true, featureFirst: true });
        expect(reloaded.branchState().activeBranchId).toBe(featureId);
        await expect(reloaded.compactAndReadDisk()).resolves.toEqual({
            lineage: featureId,
            edits: { shared: true, featureFirst: true },
        });
    });

    it('saves an edit made after the reload and keeps the two slots on separate handles', async () => {
        const { featureId } = await saveEditOnForkedBranch();
        const reloaded = await reloadPage();

        expect(reloaded.handle('root')).not.toBe(reloaded.handle(`branch_${featureId}`));
        reloaded.edit('featureSecond');

        await expect(reloaded.persistCrdtProject()).resolves.toBeUndefined();
        expect((await reloadPage()).edits()).toEqual({ shared: true, featureFirst: true, featureSecond: true });
    });

    it('keeps an edit saved on Main after switching back to it', async () => {
        const { page } = await saveEditOnForkedBranch();
        await page.switchBranch('main');
        page.edit('mainAfter');
        await page.persistCrdtProject();

        const reloaded = await reloadPage();

        expect(reloaded.edits()).toEqual({ shared: true, mainAfter: true });
        await expect(reloaded.compactAndReadDisk()).resolves.toEqual({
            lineage: 'main',
            edits: { shared: true, mainAfter: true },
        });
    });

    it('keeps each branch to its own edits when switching after a reload', async () => {
        const { featureId } = await saveEditOnForkedBranch();
        const reloaded = await reloadPage();

        await expect(reloaded.switchAndRead('main')).resolves.toEqual({ shared: true });
        reloaded.edit('mainOnly');
        await reloaded.persistCrdtProject();

        await expect(reloaded.switchAndRead(featureId)).resolves.toEqual({ shared: true, featureFirst: true });
        await expect(reloaded.switchAndRead('main')).resolves.toEqual({ shared: true, mainOnly: true });
    });

    it.each<[string, (page: Page) => Promise<void>]>([
        ['a stored Main lineage', (page) => page.storeRootLineage('main')],
        [
            'no authority record, with a root history the load rewrites,',
            async (page) => {
                // Only the root carries it, so sanitation changes no snapshot.
                page.addUnsanitizedHistory();
                await page.compactProject();
                await page.deleteStoredAuthority();
            },
        ],
        ['a version 1 authority record', (page) => page.storeVersionOneAuthority()],
    ])("keeps Main's deleted-on-fork content when %s disputes the listed fork", async (_name, disputeLineage) => {
        const { page, featureId } = await saveEditOnForkedBranch({ prepare: (created) => created.edit('x') });
        page.remove('x');
        await page.compactProject();
        await disputeLineage(page);

        const reloaded = await reloadPage();

        const recoveredId = soleRecoveredBranch(reloaded);
        const root = { shared: true, featureFirst: true };
        const forkPoint = { shared: true, x: true };
        expect(reloaded.edits()).toEqual(root);
        const { bundle } = await reloaded.readSnapshot();
        const storedRoot = load<ProjectRoot>(bundle.get('root') ?? new Uint8Array());
        expect(storedRoot.actionHistory?.entries.some((entry) => entry.action) ?? false).toBe(false);
        await expect(readEveryBranch(reloaded, [featureId, 'main', recoveredId, featureId, 'main'])).resolves.toEqual([
            forkPoint,
            forkPoint,
            root,
            forkPoint,
            forkPoint,
        ]);
    });

    it("opens the root as a recovered branch when the list names a fork and the root is Main's", async () => {
        const { featureId } = await crashBetweenListAndRoot();

        const reloaded = await reloadPage();

        const recoveredId = soleRecoveredBranch(reloaded);
        const root = { shared: true, mainOnly: true };
        expect(reloaded.edits()).toEqual(root);
        const again = await reloadPage();
        expect(soleRecoveredBranch(again)).toBe(recoveredId);
        await expect(readEveryBranch(again, ['main', featureId, recoveredId])).resolves.toEqual([
            { shared: true },
            { shared: true, featureFirst: true },
            root,
        ]);
    });

    it("opens the root as a recovered branch when the list names Main and the root is the fork's", async () => {
        const { page, featureId } = await saveEditOnForkedBranch();
        await page.commitBranchList({ ...page.branchState(), activeBranchId: 'main' });

        const reloaded = await reloadPage();

        const recoveredId = soleRecoveredBranch(reloaded);
        const root = { shared: true, featureFirst: true };
        expect(reloaded.edits()).toEqual(root);
        const again = await reloadPage();
        expect(soleRecoveredBranch(again)).toBe(recoveredId);
        await expect(readEveryBranch(again, ['main', featureId, recoveredId])).resolves.toEqual([
            { shared: true },
            { shared: true },
            root,
        ]);
    });

    it('opens as Main when the first fork was listed but never saved', async () => {
        const page = await openPage();
        page.createProject();
        page.edit('shared');
        await page.compactProject();
        await listUnsavedFork(page, 'first');

        const reloaded = await reloadPage();

        expect(reloaded.branchState().activeBranchId).toBe('main');
        expect(reloaded.recoveredBranches()).toEqual([]);
        expect(reloaded.edits()).toEqual({ shared: true });
    });

    it("opens the root as a listed later fork that was never saved, leaving Main's snapshot alone", async () => {
        const { page } = await saveEditOnForkedBranch();
        await page.switchBranch('main');
        page.edit('mainOnly');
        await page.persistCrdtProject();
        await listUnsavedFork(page, 'second');

        const reloaded = await reloadPage();

        expect(reloaded.branchState().activeBranchId).toBe('second');
        expect(reloaded.recoveredBranches()).toEqual([]);
        await expect(reloaded.storedLineage()).resolves.toBe('second');
        await expect(readEveryBranch(reloaded, ['main', 'second'])).resolves.toEqual([
            { shared: true },
            { shared: true, mainOnly: true },
        ]);
    });

    it('stays on the outgoing branch without a recovered one when a switch cannot save', async () => {
        const { page, featureId } = await saveEditOnForkedBranch();
        await page.failNextWrite();

        await expect(page.switchBranch('main')).rejects.toThrow();

        expect(page.recoveredBranches()).toEqual([]);
        expect(page.branchState().activeBranchId).toBe(featureId);
        page.edit('afterFailure');
        await page.persistCrdtProject();
        const reloaded = await reloadPage();
        expect(reloaded.recoveredBranches()).toEqual([]);
        expect(reloaded.branchState().activeBranchId).toBe(featureId);
        expect(reloaded.edits()).toEqual({ shared: true, featureFirst: true, afterFailure: true });
    });

    it('keeps everything when the first switch after a disputed load cannot save', async () => {
        const { featureId } = await crashBetweenListAndRoot();
        const reloaded = await reloadPage();
        const recoveredId = soleRecoveredBranch(reloaded);
        await reloaded.failNextWrite();

        await expect(reloaded.switchBranch('main')).rejects.toThrow();

        reloaded.edit('afterFailure');
        await reloaded.persistCrdtProject();
        const again = await reloadPage();
        expect(soleRecoveredBranch(again)).toBe(recoveredId);
        const root = { shared: true, mainOnly: true, afterFailure: true };
        expect(again.edits()).toEqual(root);
        await expect(readEveryBranch(again, ['main', featureId, recoveredId])).resolves.toEqual([
            { shared: true },
            { shared: true, featureFirst: true },
            root,
        ]);
    });

    it('recovers an unlisted root branch beside a reachable Main', async () => {
        const { recoveredId } = await loseTheRootBranchFromTheList();

        const reloaded = await reloadPage();

        expect(soleRecoveredBranch(reloaded)).toBe(recoveredId);
        expect(reloaded.edits()).toEqual({ shared: true, featureFirst: true });
        await expect(reloaded.compactAndReadDisk()).resolves.toEqual({
            lineage: recoveredId,
            edits: { shared: true, featureFirst: true },
        });
        await expect(reloaded.switchAndRead('main')).resolves.toEqual({ shared: true });
        await expect(reloaded.switchAndRead(recoveredId)).resolves.toEqual({ shared: true, featureFirst: true });
    });

    it('finds the same single recovered branch on every later reload', async () => {
        const { recoveredId } = await loseTheRootBranchFromTheList();
        const reloaded = await reloadPage();
        reloaded.edit('recoveredAfter');
        await reloaded.persistCrdtProject();

        const second = await reloadPage();
        expect(soleRecoveredBranch(second)).toBe(recoveredId);
        const third = await reloadPage();

        expect(soleRecoveredBranch(third)).toBe(recoveredId);
        const kept = { shared: true, featureFirst: true, recoveredAfter: true };
        expect(third.edits()).toEqual(kept);
        await expect(third.compactAndReadDisk()).resolves.toEqual({ lineage: recoveredId, edits: kept });
    });

    it('keeps each branch to its own content when switching around a recovered branch', async () => {
        const { recoveredId } = await loseTheRootBranchFromTheList();
        const reloaded = await reloadPage();

        await reloaded.switchBranch('main');
        reloaded.edit('mainOnly');
        await reloaded.persistCrdtProject();
        await reloaded.switchBranch(recoveredId);
        reloaded.edit('recoveredOnly');
        await reloaded.persistCrdtProject();
        const again = await reloadPage();

        expect(soleRecoveredBranch(again)).toBe(recoveredId);
        expect(again.edits()).toEqual({ shared: true, featureFirst: true, recoveredOnly: true });
        await expect(again.switchAndRead('main')).resolves.toEqual({ shared: true, mainOnly: true });
    });

    it('stores the recovered lineage during the load, before any save', async () => {
        await crashBetweenListAndRoot();

        const reloaded = await reloadPage();

        await expect(reloaded.storedLineage()).resolves.toBe(soleRecoveredBranch(reloaded));
    });

    describe('when storage rejects the lineage write of a disputed load', () => {
        async function loadWithRejectedWrite() {
            const { featureId } = await crashBetweenListAndRoot();
            const page = await openPage();
            await page.failNextWrite();
            await expect(page.loadCrdtProject()).resolves.toBe(true);
            return { page, featureId, recoveredId: soleRecoveredBranch(page) };
        }

        it('still opens the project with every branch intact', async () => {
            const { page, featureId, recoveredId } = await loadWithRejectedWrite();

            await expect(page.storedLineage()).resolves.toBe('main');
            expect(page.edits()).toEqual({ shared: true, mainOnly: true });
            await expect(readEveryBranch(page, ['main', featureId, recoveredId])).resolves.toEqual([
                { shared: true },
                { shared: true, featureFirst: true },
                { shared: true, mainOnly: true },
            ]);
        });

        it('stores the lineage with the next save', async () => {
            const { page, recoveredId } = await loadWithRejectedWrite();
            page.edit('after');

            await page.persistCrdtProject();

            await expect(page.storedLineage()).resolves.toBe(recoveredId);
            const reloaded = await reloadPage();
            expect(soleRecoveredBranch(reloaded)).toBe(recoveredId);
            expect(reloaded.edits()).toEqual({ shared: true, mainOnly: true, after: true });
        });

        it('gives the same content and one recovered branch on a reload without any save', async () => {
            await loadWithRejectedWrite();

            const reloaded = await reloadPage();

            soleRecoveredBranch(reloaded);
            expect(reloaded.edits()).toEqual({ shared: true, mainOnly: true });
        });

        it('loses nothing when a switch then cannot save either', async () => {
            const { page, featureId, recoveredId } = await loadWithRejectedWrite();
            await page.failNextWrite();

            await expect(page.switchBranch('main')).rejects.toThrow();

            page.edit('afterFailure');
            await page.persistCrdtProject();
            const reloaded = await reloadPage();
            expect(soleRecoveredBranch(reloaded)).toBe(recoveredId);
            const root = { shared: true, mainOnly: true, afterFailure: true };
            expect(reloaded.edits()).toEqual(root);
            await expect(readEveryBranch(reloaded, ['main', featureId, recoveredId])).resolves.toEqual([
                { shared: true },
                { shared: true, featureFirst: true },
                root,
            ]);
        });
    });

    it('re-reads and adopts a newer stored switch instead of recovering from a stale read', async () => {
        const { page, featureId } = await crashBetweenListAndRoot();
        const { bundle } = await page.readSnapshot();
        const forkBytes = bundle.get(`branch_${featureId}`) ?? new Uint8Array();
        const second = await openPage();
        // The other tab's document save: the fork in the root slot, under its lineage.
        await second.raceNextWrites({
            times: 1,
            rootLineage: featureId,
            records: (store) => {
                store.clear();
                for (const [key, bytes] of bundle) {
                    if (key !== 'root' && !key.startsWith('root:')) {
                        store.put(bytes, key);
                    }
                }
                store.put(forkBytes, 'root');
            },
        });

        await expect(second.loadCrdtProject()).resolves.toBe(true);

        expect(second.recoveredBranches()).toEqual([]);
        expect(second.branchState().activeBranchId).toBe(featureId);
        expect(second.edits()).toEqual({ shared: true, featureFirst: true });
        await expect(second.storedLineage()).resolves.toBe(featureId);
    });

    it('gives up with a clear error when the stored project keeps changing', async () => {
        await crashBetweenListAndRoot();
        const page = await openPage();
        await page.raceNextWrites({ times: Number.POSITIVE_INFINITY });

        await expect(page.loadCrdtProject()).rejects.toThrow('kept changing while its root branch was being stored');

        expect(page.recoveredBranches()).toEqual([]);
    });

    it.each<[string, (store: IDBObjectStore) => void]>([
        ["Main's snapshot is unreadable", (store) => store.put(new Uint8Array([1, 2, 3, 4]), 'branch_main')],
        [
            "Main's snapshot has an incremental chunk and no base",
            (store) => {
                store.delete('branch_main');
                store.put(new Uint8Array([1, 2, 3, 4]), 'branch_main:incremental:1-0');
            },
        ],
    ])('rejects a disputed load and changes nothing stored when %s', async (_name, damage) => {
        const { page } = await crashBetweenListAndRoot();
        await page.writeRecords(damage);
        const records = await page.storedRecords();
        const list = JSON.stringify(window.localStorage);
        const damaged = await openPage();

        await expect(damaged.loadCrdtProject()).rejects.toThrow();

        await expect(damaged.storedRecords()).resolves.toEqual(records);
        expect(JSON.stringify(window.localStorage)).toBe(list);
    });

    describe('when a second tab loads between a switch committing the list and saving the root', () => {
        /** Tab A, on the fork with an unsaved edit, held after its switch to Main committed the list. */
        async function holdSwitchAfterListCommit(locks: Pick<LockManager, 'request'>) {
            const { page, featureId } = await saveEditOnForkedBranch({ locks });
            page.edit('unsaved');
            const committed = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            const commit = page.branchStateAuthority.commit.bind(page.branchStateAuthority);
            const spy = vi.spyOn(page.branchStateAuthority, 'commit').mockImplementation(async (input) => {
                spy.mockRestore();
                const result = await commit(input);
                committed.resolve();
                await release.promise;
                return result;
            });
            const switched = page.switchBranch('main').then(
                () => 'switched',
                (error: unknown) => String(error)
            );
            await committed.promise;
            async function finish(): Promise<string> {
                release.resolve();
                return switched;
            }
            return { featureId, finish };
        }

        it('keeps every saved branch when the second tab stores the lineage first', async () => {
            const { locks } = createControlledLockManager();
            const { featureId, finish } = await holdSwitchAfterListCommit(locks);
            const second = await reloadPage({ locks });
            const recoveredId = soleRecoveredBranch(second);

            const outcome = await finish();

            expect(outcome).not.toBe('switched');
            const reloaded = await reloadPage();
            expect(reloaded.recoveredBranches().map(({ branchId }) => branchId)).toEqual([recoveredId]);
            expect(reloaded.branchState().activeBranchId).toBe(recoveredId);
            const [main, fork, recovered] = await readEveryBranch(reloaded, ['main', featureId, recoveredId]);
            expect([main, fork]).toEqual([{ shared: true }, { shared: true }]);
            // Only the saved edit is claimed here: the refused switch reloads the
            // stored root over whatever tab A had not saved yet.
            expect(recovered).toMatchObject({ shared: true, featureFirst: true });
        });

        it('adopts the finished switch when the root is saved before the second tab stores', async () => {
            const { locks } = createControlledLockManager();
            const { featureId, finish } = await holdSwitchAfterListCommit(locks);
            const second = await openPage({ locks });
            const settled = second.branchStateAuthority.whenSettled.bind(second.branchStateAuthority);
            const outcomes: string[] = [];
            const spy = vi.spyOn(second.branchStateAuthority, 'whenSettled').mockImplementation(async () => {
                spy.mockRestore();
                outcomes.push(await finish());
                await settled();
            });

            await expect(second.loadCrdtProject()).resolves.toBe(true);

            expect(outcomes).toEqual(['switched']);
            expect(second.recoveredBranches()).toEqual([]);
            const reloaded = await reloadPage();
            expect(reloaded.recoveredBranches()).toEqual([]);
            expect(reloaded.branchState().activeBranchId).toBe('main');
            await expect(readEveryBranch(reloaded, ['main', featureId])).resolves.toEqual([
                { shared: true },
                { shared: true, featureFirst: true, unsaved: true },
            ]);
        });
    });
});
