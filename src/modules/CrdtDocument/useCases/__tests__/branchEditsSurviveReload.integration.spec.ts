import { clone, load, loadIncremental } from '@automerge/automerge';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';

import { compareIncrementalKeys } from '../../repositories/crdtPersistence/compareIncrementalKeys';
import { BRANCH_TRANSITION_LOCK_NAME } from '../../repositories/withBranchStateLock';

// Every module graph has to start with its own state, as every page load does.
vi.mock('#/utils/HMR/createHmrPersistentState', () => ({
    createHmrPersistentState: <State>(_key: string, factory: () => State): State => factory(),
}));
vi.mock('../projection/projectProjection', () => ({ projectCrdtToStores: vi.fn() }));
const { notifyUser } = vi.hoisted(() => ({ notifyUser: vi.fn() }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser }));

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

/** `locks: null` is a browser without the Web Locks API. */
type PageOptions = { locks?: Pick<LockManager, 'request'> | null };

/** A fresh module graph over the same IndexedDB and localStorage. */
async function openPage({ locks = createControlledLockManager().locks }: PageOptions = {}) {
    vi.resetModules();
    vi.stubGlobal('navigator', { ...navigator, locks: locks ?? undefined });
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
    const { mergeBranch } = await import('../crdtBranching/mergeBranch');
    const { deleteBranch } = await import('../crdtBranching/deleteBranch');
    const { beginBranchSession } = await import('../beginBranchSession');
    const { endBranchSession } = await import('../endBranchSession');
    const { runBranchDocumentTransition } = await import('../crdtBranching/runBranchDocumentTransition');
    const { resetCrdtProjectAuthority } = await import('../resetCrdtProjectAuthority');
    const { compactProject } = await import('../compactProject');
    const { hasPendingRootLineage } = await import('../hasPendingRootLineage');
    const { heldRootLineage } = await import('../heldRootLineage');
    const { isDetachedFromDurableRoot } = await import('../isDetachedFromDurableRoot');
    const { loadCrdtProject } = await import('../loadCrdtProject');
    const { persistCrdtProject } = await import('../persistCrdtProject');
    const { pushUndoEntry, captureUndoHistory } = await import('#/modules/Command/useCases');

    fillCrdtDocumentRegisteredPorts();
    branchSwitchTransport.configure({
        isIdle: () => true,
        stop: () => Promise.resolve(),
        hasActiveRecording: () => false,
        stopRecording: () => Promise.resolve(),
    });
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
        return doc.edits;
    }

    return {
        compactProject,
        forkProjectBranch,
        hasPendingRootLineage,
        heldRootLineage,
        isDetachedFromDurableRoot,
        loadCrdtProject,
        onRootInstallation: (listener: () => void) => automergeRepository.onRootInstallation(listener),
        persistCrdtProject,
        switchBranch,
        mergeBranch,
        deleteBranch,
        beginBranchSession,
        endBranchSession,
        resetCrdtProjectAuthority,
        branchState,
        branchStateAuthority,
        pushUndoEntry,
        captureUndoHistory,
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
        /** A document transition with the list change `createDrumPreviewBranches` makes. */
        createPreviewBranch(): Promise<void> {
            const previousState = branchState();
            const record = {
                branchId: 'preview',
                name: 'preview',
                rootDocId: 'branch_preview',
                sourceBranchId: previousState.activeBranchId,
                createdAt: 1,
                createdFromHeads: [],
                note: '',
            };
            return runBranchDocumentTransition({
                affectedDocIds: [record.rootDocId],
                previousState,
                apply: () => {
                    const root = automergeRepository.getDoc('root');
                    if (!root) {
                        throw new Error('Expected a root document');
                    }
                    automergeRepository.insertDoc(record.rootDocId, clone(root));
                    return {
                        nextState: {
                            branches: [...previousState.branches, record],
                            activeBranchId: previousState.activeBranchId,
                        },
                        result: undefined,
                    };
                },
            });
        },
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
            return { lineage: authority.rootLineage, edits: load<ProjectRoot>(bytes).edits };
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
        /** Make this page's next IndexedDB read fail, as a storage error would. */
        async failNextRead(): Promise<void> {
            const opened = await database();
            const original = opened.transaction.bind(opened);
            const spy = vi.spyOn(opened, 'transaction').mockImplementation((...args) => {
                if (args[1] === 'readonly') {
                    spy.mockRestore();
                    throw new DOMException('Storage read failed', 'UnknownError');
                }
                return original(...args);
            });
        },
        async clearRecords(): Promise<void> {
            await writeRecords((store) => store.clear());
        },
        /** Make every IndexedDB write fail until the returned function is called. */
        async blockAllWrites(): Promise<() => void> {
            const opened = await database();
            const original = opened.transaction.bind(opened);
            const spy = vi.spyOn(opened, 'transaction').mockImplementation((...args) => {
                if (args[1] === 'readwrite') {
                    throw new DOMException('Storage is full', 'QuotaExceededError');
                }
                return original(...args);
            });
            return () => spy.mockRestore();
        },
        /** Start `run` as this page begins its next IndexedDB write. */
        async onNextWrite(run: () => void): Promise<void> {
            const opened = await database();
            const original = opened.transaction.bind(opened);
            const spy = vi.spyOn(opened, 'transaction').mockImplementation((...args) => {
                if (args[1] === 'readwrite') {
                    spy.mockRestore();
                    run();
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
            skip = 0,
            rootLineage,
            records = () => {},
        }: {
            times: number;
            skip?: number;
            rootLineage?: string;
            records?: (store: IDBObjectStore) => void;
        }): Promise<void> {
            const opened = await database();
            const { authority } = await readSnapshot();
            const original = opened.transaction.bind(opened);
            let seen = 0;
            let raced = 0;
            const spy = vi.spyOn(opened, 'transaction').mockImplementation((...args) => {
                const tx = original(...args);
                if (args[1] === 'readwrite') {
                    seen++;
                    if (seen > skip && raced < times) {
                        raced++;
                        const store = tx.objectStore(STORE_NAME);
                        records(store);
                        const newer = {
                            epoch: authority.epoch,
                            revision: authority.revision + raced,
                            rootLineage: rootLineage ?? authority.rootLineage,
                        };
                        store.put(encodePersistenceAuthority(newer), PERSISTENCE_AUTHORITY_KEY);
                        if (raced === times) {
                            spy.mockRestore();
                        }
                    }
                }
                return tx;
            });
        },
        async storedRecords(): Promise<[string, number[]][]> {
            const opened = await database();
            const stored = await new Promise<{ keys: IDBValidKey[]; bytes: Uint8Array[] }>((resolve, reject) => {
                const transaction = opened.transaction(STORE_NAME, 'readonly');
                const keys = transaction.objectStore(STORE_NAME).getAllKeys();
                const values = transaction.objectStore(STORE_NAME).getAll();
                transaction.oncomplete = () => resolve({ keys: keys.result, bytes: values.result as Uint8Array[] });
                transaction.onerror = () => reject(transaction.error ?? new Error('IDB read failed'));
            });
            return stored.keys.map((key, index) => {
                if (typeof key !== 'string') {
                    throw new TypeError(`Expected a string record key at index ${index}`);
                }
                return [key, Array.from(stored.bytes[index] ?? [])];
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

/** Main is active with a saved edit its snapshot, taken at the fork, does not hold. */
async function saveEditOnMainSinceItsSnapshot() {
    const { page, featureId } = await saveEditOnForkedBranch();
    await page.switchBranch('main');
    page.edit('mainOnly');
    await page.persistCrdtProject();
    return { page, featureId };
}

/** The list names the fork while the stored root and lineage are Main's. */
async function crashBetweenListAndRoot() {
    const { page, featureId } = await saveEditOnMainSinceItsSnapshot();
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

/**
 * Start `transition` and hold it once its branch list is committed. The returned
 * call lets it go on and reports how it ended.
 */
async function holdAfterListCommit(page: Page, transition: () => Promise<unknown>): Promise<() => Promise<string>> {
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
    const ended = transition().then(
        () => 'switched',
        (error: unknown) => String(error)
    );
    await committed.promise;
    return () => {
        release.resolve();
        return ended;
    };
}

/** The fork commits the list and is never let on to its document write, as when the tab dies. */
async function dieMidFork(page: Page): Promise<string> {
    await holdAfterListCommit(page, () => page.forkProjectBranch('second'));
    return page.branchState().activeBranchId;
}

/**
 * The fork's document write fails and the list cannot be written back, so storage
 * keeps naming the fork. The tab lives on and saves one more edit.
 */
async function saveAfterForkThatCouldNotRollBackItsList() {
    const { page, featureId } = await saveEditOnMainSinceItsSnapshot();
    await page.failNextWrite();
    const setItem = Storage.prototype.setItem;
    let listWrites = 0;
    const fullStorage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
        listWrites++;
        if (listWrites > 1) {
            throw new DOMException('Storage is full', 'QuotaExceededError');
        }
        setItem.call(this, key, value);
    });
    await expect(page.forkProjectBranch('second')).rejects.toThrow();
    fullStorage.mockRestore();
    page.edit('later');
    await page.persistCrdtProject();
    return { featureId };
}

function listedIds(page: Page): string[] {
    return page.branchState().branches.map(({ branchId }) => branchId);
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
        vi.useRealTimers();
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

    describe('when a later fork was listed but never finished saving', () => {
        const mainSnapshot = { shared: true };
        const featureContent = { shared: true, featureFirst: true };
        const newerMain = { shared: true, mainOnly: true };

        it("keeps the newer edits in one recovered branch across reloads and a save, leaving Main's snapshot", async () => {
            const { page, featureId } = await saveEditOnMainSinceItsSnapshot();
            await listUnsavedFork(page, 'second');

            const reloaded = await reloadPage();

            const recoveredId = soleRecoveredBranch(reloaded);
            expect(listedIds(reloaded)).toEqual(['main', featureId, 'second', recoveredId]);
            expect(reloaded.edits()).toEqual(newerMain);
            await expect(reloaded.storedLineage()).resolves.toBe(recoveredId);

            const records = await reloaded.storedRecords();
            const list = JSON.stringify(window.localStorage);
            const state = reloaded.branchState();
            await expect(reloaded.switchBranch('second')).rejects.toThrow('Branch document not found');
            await expect(reloaded.mergeBranch('second')).rejects.toThrow('missing documents');
            expect(reloaded.branchState()).toEqual(state);
            expect(reloaded.edits()).toEqual(newerMain);
            expect(reloaded.handle('branch_second')).toBeUndefined();
            await expect(reloaded.storedRecords()).resolves.toEqual(records);
            expect(JSON.stringify(window.localStorage)).toBe(list);

            const again = await reloadPage();
            expect(soleRecoveredBranch(again)).toBe(recoveredId);
            again.edit('after');
            await again.persistCrdtProject();
            const third = await reloadPage();
            expect(soleRecoveredBranch(third)).toBe(recoveredId);
            await expect(readEveryBranch(third, ['main', featureId, recoveredId])).resolves.toEqual([
                mainSnapshot,
                featureContent,
                { ...newerMain, after: true },
            ]);
        });

        it('keeps the newer saved edits openable after the tab dies mid-fork and that fork is deleted', async () => {
            const { page } = await saveEditOnMainSinceItsSnapshot();
            const secondForkId = await dieMidFork(page);
            await expect(page.storedLineage()).resolves.toBe('main');

            const reloaded = await reloadPage();
            await reloaded.switchBranch('main');
            await reloaded.deleteBranch(secondForkId);
            await reloaded.persistCrdtProject();
            const again = await reloadPage();

            expect(listedIds(again)).not.toContain(secondForkId);
            await again.switchBranch('main');
            await expect(readEveryBranch(again, listedIds(again))).resolves.toEqual([
                mainSnapshot,
                featureContent,
                newerMain,
            ]);
        });

        it('recovers the later edit too when the fork failed and the list rollback could not be written', async () => {
            const { featureId } = await saveAfterForkThatCouldNotRollBackItsList();

            const reloaded = await reloadPage();

            const recoveredId = soleRecoveredBranch(reloaded);
            const secondForkId = reloaded.branchState().branches.find(({ name }) => name === 'second')?.branchId ?? '';
            const kept = { ...newerMain, later: true };
            expect(listedIds(reloaded)).toEqual(['main', featureId, secondForkId, recoveredId]);
            expect(reloaded.edits()).toEqual(kept);
            await reloaded.switchBranch('main');
            await reloaded.deleteBranch(secondForkId);
            await reloaded.persistCrdtProject();
            const again = await reloadPage();
            expect(listedIds(again)).toEqual(['main', featureId, recoveredId]);
            await expect(readEveryBranch(again, ['main', featureId, recoveredId])).resolves.toEqual([
                mainSnapshot,
                featureContent,
                kept,
            ]);
        });

        it('opens with storage unchanged while storage is still full, and recovers every edit on the next load', async () => {
            const { featureId } = await saveAfterForkThatCouldNotRollBackItsList();
            const kept = { ...newerMain, later: true };
            const full = await openPage();
            const records = await full.storedRecords();
            const list = JSON.stringify(window.localStorage);
            await full.failNextWrite();

            await expect(full.loadCrdtProject()).resolves.toBe(true);

            expect(full.edits()).toEqual(kept);
            await expect(full.storedRecords()).resolves.toEqual(records);
            expect(JSON.stringify(window.localStorage)).toBe(list);
            const reloaded = await reloadPage();
            const recoveredId = soleRecoveredBranch(reloaded);
            await expect(readEveryBranch(reloaded, ['main', featureId, recoveredId])).resolves.toEqual([
                mainSnapshot,
                featureContent,
                kept,
            ]);
        });

        it('brings the newer edits back to Main by merging the recovered branch', async () => {
            const { page, featureId } = await saveEditOnMainSinceItsSnapshot();
            await dieMidFork(page);
            const reloaded = await reloadPage();
            const recoveredId = soleRecoveredBranch(reloaded);

            await expect(reloaded.switchAndRead('main')).resolves.toEqual(mainSnapshot);
            await reloaded.mergeBranch(recoveredId);
            await reloaded.persistCrdtProject();
            const again = await reloadPage();

            expect(again.branchState().activeBranchId).toBe('main');
            expect(again.edits()).toEqual(newerMain);
            await expect(readEveryBranch(again, [featureId, recoveredId, 'main'])).resolves.toEqual([
                featureContent,
                newerMain,
                newerMain,
            ]);
        });

        it("keeps the root from another tab's unfinished fork when a refused switch brings in its list", async () => {
            const { page, featureId } = await saveEditOnMainSinceItsSnapshot();
            const secondForkId = await dieMidFork(await reloadPage());
            // A dead tab's locks are released.
            vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });

            await expect(page.switchBranch(featureId)).rejects.toThrow('conflict');

            const recoveredId = soleRecoveredBranch(page);
            expect(listedIds(page)).toEqual(['main', featureId, secondForkId, recoveredId]);
            expect(page.edits()).toEqual(newerMain);
            await page.deleteBranch(secondForkId);
            await page.persistCrdtProject();
            const reloaded = await reloadPage();
            expect(listedIds(reloaded)).toEqual(['main', featureId, recoveredId]);
            await expect(readEveryBranch(reloaded, ['main', featureId, recoveredId])).resolves.toEqual([
                mainSnapshot,
                featureContent,
                newerMain,
            ]);
        });

        it('forks again once that fork is deleted, leaving the recovered branch and Main unchanged', async () => {
            const { page, featureId } = await saveEditOnMainSinceItsSnapshot();
            const secondForkId = await dieMidFork(page);
            const reloaded = await reloadPage();
            const recoveredId = soleRecoveredBranch(reloaded);
            await reloaded.switchBranch('main');
            await reloaded.deleteBranch(secondForkId);

            const thirdForkId = await reloaded.forkProjectBranch('third');
            reloaded.edit('thirdOnly');
            await reloaded.persistCrdtProject();
            const again = await reloadPage();

            expect(listedIds(again)).toEqual(['main', featureId, recoveredId, thirdForkId]);
            expect(again.branchState().activeBranchId).toBe(thirdForkId);
            await expect(readEveryBranch(again, ['main', featureId, recoveredId, thirdForkId])).resolves.toEqual([
                mainSnapshot,
                featureContent,
                newerMain,
                { ...mainSnapshot, thirdOnly: true },
            ]);
        });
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

        /** Returns the call that lets storage work again. */
        type RefuseNextCommit = () => Promise<() => void>;

        it.each<[string, string, RefuseNextCommit]>([
            [
                'the list cannot be written',
                'write-failed',
                async () => {
                    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
                        throw new DOMException('Storage is full', 'QuotaExceededError');
                    });
                    return () => full.mockRestore();
                },
            ],
            [
                'another tab committed the list first',
                'conflict',
                async () => {
                    const other = await openPage();
                    await other.commitBranchList(other.branchState());
                    return () => {};
                },
            ],
        ])('keeps one recovered branch when a switch is then refused because %s', async (_name, reason, refuse) => {
            const { page, featureId } = await loadWithRejectedWrite();
            const allowWrites = await refuse();

            await expect(page.switchBranch('main')).rejects.toThrow(reason);

            allowWrites();
            const recoveredId = soleRecoveredBranch(page);
            page.edit('afterRefusal');
            await page.persistCrdtProject();
            const reloaded = await reloadPage();
            expect(soleRecoveredBranch(reloaded)).toBe(recoveredId);
            expect(listedIds(reloaded)).toEqual(['main', featureId, recoveredId]);
            await expect(readEveryBranch(reloaded, ['main', featureId, recoveredId])).resolves.toEqual([
                { shared: true },
                { shared: true, featureFirst: true },
                { shared: true, mainOnly: true, afterRefusal: true },
            ]);
        });
    });

    describe('when a disputed load stores the branch it opens', () => {
        /** The branch list as the next tab to open would read it. */
        const storedList = async () => (await openPage()).branchState();
        const withoutAuthority = (records: [string, number[]][]) =>
            records.filter(([key]) => !key.includes('authority'));

        /** A disputed load held at its list commit, as `commit` decides. */
        async function loadUpToListCommit(commit: (page: Page) => Promise<unknown>) {
            await crashBetweenListAndRoot();
            const page = await openPage();
            const reached = Promise.withResolvers<void>();
            const original = page.branchStateAuthority.commit.bind(page.branchStateAuthority);
            const spy = vi.spyOn(page.branchStateAuthority, 'commit').mockImplementationOnce(async (input) => {
                reached.resolve();
                await commit(page);
                return original(input);
            });
            const loading = page.loadCrdtProject();
            await Promise.race([reached.promise, loading]);
            return { page, loading, spy };
        }

        it.each<[string, () => Promise<unknown>, string[]]>([
            ['a crashed switch', crashBetweenListAndRoot, ['main', 'feature']],
            ['an unlisted root branch', loseTheRootBranchFromTheList, ['main']],
        ])(
            'keeps the branch recovered from %s open through a collaboration session',
            async (_name, arrange, listed) => {
                await arrange();
                const page = await reloadPage();
                const recoveredId = soleRecoveredBranch(page);
                const ids = listedIds(page);
                expect(ids).toHaveLength(listed.length + 1);
                page.edit('unsaved');
                const content = page.edits();

                const begun = await page.beginBranchSession();
                if (begun.status !== 'begun') {
                    throw new Error(`Expected a session: ${begun.reason}`);
                }
                expect(soleRecoveredBranch(page)).toBe(recoveredId);
                await page.endBranchSession(begun.handle);
                expect(soleRecoveredBranch(page)).toBe(recoveredId);
                expect(listedIds(page)).toEqual(ids);
                expect(page.edits()).toEqual(content);

                const forkId = await page.forkProjectBranch('next');
                await page.switchBranch('main');
                const reloaded = await reloadPage();
                expect(listedIds(reloaded)).toEqual([...ids, forkId]);
                const before = [{ shared: true }, { shared: true, featureFirst: true }].slice(0, ids.length - 1);
                await expect(readEveryBranch(reloaded, [...ids, forkId])).resolves.toEqual([
                    ...before,
                    content,
                    content,
                ]);
            }
        );

        it('lists the recovered branch durably, so the next load has nothing to dispute', async () => {
            await crashBetweenListAndRoot();
            const first = await reloadPage();
            const recoveredId = soleRecoveredBranch(first);

            expect(await storedList()).toEqual(first.branchState());
            const manager = createControlledLockManager();
            const next = await reloadPage({ locks: manager.locks });

            expect(manager.requestedNames).not.toContain(BRANCH_TRANSITION_LOCK_NAME);
            expect(soleRecoveredBranch(next)).toBe(recoveredId);
        });

        it('opens with the stored list untouched when storage is full at the list commit, and stores it next time', async () => {
            await crashBetweenListAndRoot();
            const page = await openPage();
            const records = await page.storedRecords();
            const list = JSON.stringify(window.localStorage);
            const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
                throw new DOMException('Storage is full', 'QuotaExceededError');
            });

            await expect(page.loadCrdtProject()).resolves.toBe(true);
            full.mockRestore();

            const recoveredId = soleRecoveredBranch(page);
            await expect(page.storedLineage()).resolves.toBe(recoveredId);
            expect(withoutAuthority(await page.storedRecords())).toEqual(withoutAuthority(records));
            expect(JSON.stringify(window.localStorage)).toBe(list);
            const next = await reloadPage();
            expect(soleRecoveredBranch(next)).toBe(recoveredId);
            expect(await storedList()).toEqual(next.branchState());
            await expect(readEveryBranch(next, listedIds(next))).resolves.toEqual([
                { shared: true },
                { shared: true, featureFirst: true },
                { shared: true, mainOnly: true },
            ]);
        });

        it("keeps another tab's list change that lands before the load commits its own", async () => {
            let other: Page | undefined;
            const renamed = (state: ReturnType<Page['branchState']>) => ({
                ...state,
                branches: state.branches.map((branch) =>
                    branch.branchId === 'main' ? { ...branch, name: 'Renamed elsewhere' } : branch
                ),
            });
            const { page, loading, spy } = await loadUpToListCommit(async () => {
                other = await openPage();
                await other.commitBranchList(renamed(other.branchState()));
            });

            await expect(loading).resolves.toBe(true);

            expect(spy).toHaveBeenCalledTimes(1);
            const recoveredId = soleRecoveredBranch(page);
            expect(page.branchState().branches[0]?.name).toBe('Renamed elsewhere');
            const next = await reloadPage();
            expect(soleRecoveredBranch(next)).toBe(recoveredId);
            expect(next.branchState().branches[0]?.name).toBe('Renamed elsewhere');
            await expect(readEveryBranch(next, listedIds(next))).resolves.toEqual([
                { shared: true },
                { shared: true, featureFirst: true },
                { shared: true, mainOnly: true },
            ]);
        });

        it('refuses its list when this tab deletes a branch while the lineage is being written', async () => {
            const { page: writer, featureId } = await saveEditOnForkedBranch();
            const thirdId = await writer.forkProjectBranch('third');
            await writer.switchBranch('main');
            writer.edit('mainOnly');
            await writer.persistCrdtProject();
            await writer.commitBranchList({ ...writer.branchState(), activeBranchId: featureId });
            const page = await openPage();
            const commit = vi.spyOn(page.branchStateAuthority, 'commit');
            let deleting: Promise<void> | undefined;
            await page.onNextWrite(() => {
                deleting = page.deleteBranch(thirdId);
            });

            await expect(page.loadCrdtProject()).resolves.toBe(true);
            await expect(deleting).resolves.toBeUndefined();

            // The delete's commit, then the load's.
            await expect(Promise.all(commit.mock.results.map(({ value }) => value))).resolves.toEqual([
                expect.objectContaining({ status: 'committed' }),
                { status: 'refused', reason: 'conflict' },
            ]);
            const recoveredId = soleRecoveredBranch(page);
            expect(listedIds(page)).toEqual(['main', featureId, recoveredId]);
            await page.persistCrdtProject();
            const next = await reloadPage();
            expect(soleRecoveredBranch(next)).toBe(recoveredId);
            expect(listedIds(next)).toEqual(['main', featureId, recoveredId]);
            await expect(readEveryBranch(next, ['main', featureId, recoveredId])).resolves.toEqual([
                { shared: true },
                { shared: true, featureFirst: true },
                { shared: true, mainOnly: true },
            ]);
        });

        it("keeps its own list, storing nothing, while another tab's session has projected a renamed one", async () => {
            const manager = createControlledLockManager();
            await crashBetweenListAndRoot();
            const page = await openPage({ locks: manager.locks });
            const names = () => page.branchState().branches.map(({ name }) => name);
            const ownNames = names();
            const owner = await openPage({ locks: manager.locks });
            const begun = await owner.branchStateAuthority.beginSession();
            if (begun.status !== 'begun') {
                throw new Error(`Expected a session: ${begun.reason}`);
            }
            await owner.branchStateAuthority.projectSession(begun.handle, {
                ...owner.branchState(),
                branches: owner.branchState().branches.map((branch) => ({ ...branch, name: `peer ${branch.name}` })),
            });
            const records = await page.storedRecords();
            const list = JSON.stringify(window.localStorage);

            await expect(page.loadCrdtProject()).resolves.toBe(true);

            expect(page.branchState().activeBranchId).toBe('main');
            expect(names()).toEqual(ownNames);
            await expect(page.storedRecords()).resolves.toEqual(records);
            expect(JSON.stringify(window.localStorage)).toBe(list);
        });

        it('reuses the recovered id when the tab dies between the lineage write and the list commit', async () => {
            const list = () => JSON.stringify(window.localStorage);
            let listBefore = '';
            const { page, spy } = await loadUpToListCommit(() => {
                listBefore = list();
                return new Promise<never>(() => {});
            });
            expect(spy).toHaveBeenCalledTimes(1);
            const recoveredId = await page.storedLineage();
            expect(list()).toBe(listBefore);

            const next = await reloadPage();

            expect(soleRecoveredBranch(next)).toBe(recoveredId);
            expect((await storedList()).branches.map(({ branchId }) => branchId)).toEqual(listedIds(next));
            expect(listedIds(next)).toHaveLength(3);
            await expect(readEveryBranch(next, listedIds(next))).resolves.toEqual([
                { shared: true },
                { shared: true, featureFirst: true },
                { shared: true, mainOnly: true },
            ]);
        });

        it('keeps a branch another tab forked after this tab read the list', async () => {
            const { page: writer, featureId } = await saveEditOnForkedBranch();
            const page = await openPage();
            const thirdId = await writer.forkProjectBranch('third');
            writer.edit('thirdOnly');
            await writer.persistCrdtProject();
            await writer.commitBranchList({ ...writer.branchState(), activeBranchId: 'main' });

            await expect(page.loadCrdtProject()).resolves.toBe(true);

            const recoveredId = soleRecoveredBranch(page);
            expect(listedIds(page)).toEqual(['main', featureId, thirdId, recoveredId]);
            expect(await storedList()).toEqual(page.branchState());
            const next = await reloadPage();
            await expect(readEveryBranch(next, listedIds(next))).resolves.toEqual([
                { shared: true },
                { shared: true, featureFirst: true },
                { shared: true, featureFirst: true },
                { shared: true, featureFirst: true, thirdOnly: true },
            ]);
        });

        it('loses nothing when a refused delete re-reads the list and a switch follows', async () => {
            const { featureId } = await crashBetweenListAndRoot();
            const page = await reloadPage();
            const recoveredId = soleRecoveredBranch(page);
            const other = await openPage();
            await other.commitBranchList(other.branchState());
            page.edit('unsaved');

            await expect(page.deleteBranch(featureId)).rejects.toThrow('conflict');

            expect(soleRecoveredBranch(page)).toBe(recoveredId);
            await page.switchBranch('main');
            const next = await reloadPage();
            await expect(readEveryBranch(next, ['main', featureId, recoveredId])).resolves.toEqual([
                { shared: true },
                { shared: true, featureFirst: true },
                { shared: true, mainOnly: true, unsaved: true },
            ]);
        });
    });

    it('writes nothing on a load without a disagreement', async () => {
        await saveEditOnForkedBranch();
        const page = await openPage();
        const records = await page.storedRecords();
        const list = JSON.stringify(window.localStorage);
        const commit = vi.spyOn(page.branchStateAuthority, 'commit');

        await expect(page.loadCrdtProject()).resolves.toBe(true);

        expect(commit).not.toHaveBeenCalled();
        await expect(page.storedRecords()).resolves.toEqual(records);
        expect(JSON.stringify(window.localStorage)).toBe(list);
    });

    it("keeps every saved edit when a refused delete brings in another tab's unfinished fork", async () => {
        const { page, featureId } = await saveEditOnMainSinceItsSnapshot();
        const secondForkId = await dieMidFork(await reloadPage());
        // A dead tab's locks are released.
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        await expect(page.deleteBranch(featureId)).rejects.toThrow('conflict');
        expect(page.branchState().activeBranchId).toBe(secondForkId);

        await expect(page.switchBranch(featureId)).rejects.toThrow('Active root lineage changed');
        page.edit('later');
        await page.persistCrdtProject();

        const next = await reloadPage();
        const recoveredId = soleRecoveredBranch(next);
        await expect(readEveryBranch(next, ['main', featureId, recoveredId])).resolves.toEqual([
            { shared: true },
            { shared: true, featureFirst: true },
            { shared: true, mainOnly: true, later: true },
        ]);
    });

    it("recovers the root when a document transition fails, not giving it to another tab's unfinished fork", async () => {
        const { page, featureId } = await saveEditOnMainSinceItsSnapshot();
        const secondForkId = await dieMidFork(await reloadPage());
        // A dead tab's locks are released.
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        await expect(page.deleteBranch(featureId)).rejects.toThrow('conflict');
        expect(page.branchState().activeBranchId).toBe(secondForkId);
        await page.failNextWrite();
        const commit = vi.spyOn(page.branchStateAuthority, 'commit');

        await expect(page.createPreviewBranch()).rejects.toThrow('Storage is full');

        // The transition's list and its rollback; the rollback load stores none.
        await expect(Promise.all(commit.mock.results.map(({ value }) => value))).resolves.toEqual([
            expect.objectContaining({ status: 'committed' }),
            expect.objectContaining({ status: 'committed' }),
        ]);
        const recoveredId = soleRecoveredBranch(page);
        expect(page.edits()).toEqual({ shared: true, mainOnly: true });
        await page.deleteBranch(secondForkId);
        await page.persistCrdtProject();
        const reloaded = await reloadPage();
        expect(listedIds(reloaded)).toEqual(['main', featureId, recoveredId]);
        await expect(readEveryBranch(reloaded, ['main', featureId, recoveredId])).resolves.toEqual([
            { shared: true },
            { shared: true, featureFirst: true },
            { shared: true, mainOnly: true },
        ]);
    });

    /** The two ways a load loses the right to commit: its caller withdraws it, or the project is replaced. */
    const supersessions = [
        {
            route: 'its caller withdraws it',
            supersede: (_page: Page, withdraw: () => void) => withdraw(),
        },
        {
            route: 'the project is reset',
            supersede: (page: Page) => page.resetCrdtProjectAuthority('replacement'),
        },
    ];

    it.each(supersessions)(
        'names no owner for a load superseded while it reads the project it disputes, as $route',
        async ({ supersede }) => {
            await loseTheRootBranchFromTheList();
            const page = await openPage();
            const list = JSON.stringify(window.localStorage);
            const commit = vi.spyOn(page.branchStateAuthority, 'commit');
            const settled = page.branchStateAuthority.whenSettled.bind(page.branchStateAuthority);
            let withdrawn = false;
            const superseded = vi.fn(() =>
                supersede(page, () => {
                    withdrawn = true;
                })
            );
            // The first wait is the read before the transition lock, the second the read under it.
            vi.spyOn(page.branchStateAuthority, 'whenSettled')
                .mockImplementationOnce(settled)
                .mockImplementationOnce(async () => {
                    superseded();
                    await settled();
                });

            await expect(page.loadCrdtProject({ shouldCommit: () => !withdrawn })).resolves.toBe(false);

            expect(superseded).toHaveBeenCalledOnce();
            expect(commit).not.toHaveBeenCalled();
            expect(page.recoveredBranches()).toEqual([]);
            expect(JSON.stringify(window.localStorage)).toBe(list);
        }
    );

    it.each(supersessions)(
        'leaves the newer list alone for a load superseded while its list commit is in flight, as $route',
        async ({ supersede }) => {
            await crashBetweenListAndRoot();
            const page = await openPage();
            const original = page.branchStateAuthority.commit.bind(page.branchStateAuthority);
            let withdrawn = false;
            const superseded = vi.fn(() =>
                supersede(page, () => {
                    withdrawn = true;
                })
            );
            // Another writer moves the list on, so the commit is refused as well.
            vi.spyOn(page.branchStateAuthority, 'commit').mockImplementationOnce(async (input) => {
                superseded();
                const other = await openPage();
                await other.commitBranchList(other.branchState());
                return original(input);
            });

            await expect(page.loadCrdtProject({ shouldCommit: () => !withdrawn })).resolves.toBe(false);

            expect(superseded).toHaveBeenCalledOnce();
            expect(page.recoveredBranches()).toEqual([]);
        }
    );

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

    it.each<[string, (store: IDBObjectStore) => void, 'corrupt-document' | 'orphan-incremental', string[]]>([
        [
            "Main's snapshot is unreadable",
            (store) => store.put(new Uint8Array([1, 2, 3, 4]), 'branch_main'),
            'corrupt-document',
            ['branch_main'],
        ],
        [
            "Main's snapshot has an incremental chunk and no base",
            (store) => {
                store.delete('branch_main');
                store.put(new Uint8Array([1, 2, 3, 4]), 'branch_main:incremental:1-0');
            },
            'orphan-incremental',
            ['branch_main:incremental:1-0'],
        ],
    ])(
        'opens the readable root and preserves the damaged records when %s',
        async (_name, damage, reason, damagedKeys) => {
            const { page } = await crashBetweenListAndRoot();
            await page.writeRecords(damage);
            const before = await page.storedRecords();
            const damagedBefore = before.filter(([key]) => damagedKeys.includes(key));
            expect(damagedBefore.map(([key]) => key)).toEqual(damagedKeys);
            const damaged = await openPage();
            const { unreadableStoredDocumentsStore } = await import('../../stores/unreadableStoredDocumentsStore');
            notifyUser.mockClear();

            await expect(damaged.loadCrdtProject()).resolves.toBe(true);

            // The unreadable backing doc counts as a snapshot, so the disputed root is
            // recovered into a new branch rather than handed to Main.
            expect(damaged.edits()).toEqual({ shared: true, mainOnly: true });
            const recoveredId = soleRecoveredBranch(damaged);
            expect(damaged.recoveredBranches()).toHaveLength(1);
            await expect(damaged.storedLineage()).resolves.toBe(recoveredId);
            expect(unreadableStoredDocumentsStore.value).toEqual([{ docId: 'branch_main', keys: damagedKeys, reason }]);
            expect(notifyUser).toHaveBeenCalledWith(
                'Branch "Main" could not be read from storage. The project opened with the remaining readable branches, and the damaged data was left untouched in storage.',
                'warning'
            );

            const preservedRecordsAfter = async () =>
                (await damaged.storedRecords()).filter(([key]) => damagedKeys.includes(key));
            await expect(preservedRecordsAfter()).resolves.toEqual(damagedBefore);

            await damaged.compactProject();

            await expect(preservedRecordsAfter()).resolves.toEqual(damagedBefore);
            expect(unreadableStoredDocumentsStore.value).toEqual([{ docId: 'branch_main', keys: damagedKeys, reason }]);
        }
    );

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

        it('makes the second tab wait, keeping the unsaved edit and adding no recovered branch', async () => {
            const manager = createControlledLockManager();
            const { featureId, finish } = await holdSwitchAfterListCommit(manager.locks);
            const second = await openPage({ locks: manager.locks });
            const stored = await second.storedRecords();
            const requested = manager.nextRequest(BRANCH_TRANSITION_LOCK_NAME);
            const loading = second.loadCrdtProject();
            await requested;
            await expect(second.storedRecords()).resolves.toEqual(stored);

            await expect(finish()).resolves.toBe('switched');
            await expect(loading).resolves.toBe(true);

            expect(second.recoveredBranches()).toEqual([]);
            expect(second.branchState().activeBranchId).toBe('main');
            const reloaded = await reloadPage();
            expect(reloaded.recoveredBranches()).toEqual([]);
            await expect(readEveryBranch(reloaded, ['main', featureId])).resolves.toEqual([
                { shared: true },
                { shared: true, featureFirst: true, unsaved: true },
            ]);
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

    describe('when a second tab loads during a fork', () => {
        /** Tab A, on the first fork with an unsaved edit, held after its second fork committed the list. */
        async function holdForkAfterListCommit(locks: Pick<LockManager, 'request'>) {
            const { page, featureId } = await saveEditOnForkedBranch({ locks });
            page.edit('unsaved');
            const finish = await holdAfterListCommit(page, () => page.forkProjectBranch('second'));
            const secondForkId = page.branchState().activeBranchId;
            return { featureId, secondForkId, finish };
        }

        const forked = { shared: true, featureFirst: true, unsaved: true };

        async function expectForkKept(featureId: string, secondForkId: string): Promise<void> {
            const reloaded = await reloadPage();
            expect(reloaded.recoveredBranches()).toEqual([]);
            expect(reloaded.branchState().activeBranchId).toBe(secondForkId);
            expect(reloaded.edits()).toEqual(forked);
            await expect(readEveryBranch(reloaded, ['main', featureId, secondForkId])).resolves.toEqual([
                { shared: true },
                forked,
                forked,
            ]);
        }

        it('makes the second tab wait for the fork to finish', async () => {
            const manager = createControlledLockManager();
            const { featureId, secondForkId, finish } = await holdForkAfterListCommit(manager.locks);
            await expect(
                manager.locks.request(BRANCH_TRANSITION_LOCK_NAME, { ifAvailable: true }, (lock) => lock === null)
            ).resolves.toBe(true);
            const second = await openPage({ locks: manager.locks });
            const requested = manager.nextRequest(BRANCH_TRANSITION_LOCK_NAME);
            const loading = second.loadCrdtProject();
            await requested;

            await expect(finish()).resolves.toBe('switched');
            await expect(loading).resolves.toBe(true);

            expect(second.recoveredBranches()).toEqual([]);
            expect(second.branchState().activeBranchId).toBe(secondForkId);
            expect(second.edits()).toEqual(forked);
            await expectForkKept(featureId, secondForkId);
        });

        it('adopts the finished fork when it is saved before the second tab decides', async () => {
            const { locks } = createControlledLockManager();
            const { featureId, secondForkId, finish } = await holdForkAfterListCommit(locks);
            const second = await openPage({ locks });
            const settled = second.branchStateAuthority.whenSettled.bind(second.branchStateAuthority);
            const spy = vi.spyOn(second.branchStateAuthority, 'whenSettled').mockImplementation(async () => {
                spy.mockRestore();
                await finish();
                await settled();
            });

            await expect(second.loadCrdtProject()).resolves.toBe(true);

            expect(second.recoveredBranches()).toEqual([]);
            await expectForkKept(featureId, secondForkId);
        });
    });

    // No snapshot exists yet, so a load that decided from its first read would
    // keep that read's documents and name Main without writing anything.
    it('reads again after waiting out a first fork, and opens the finished fork', async () => {
        const manager = createControlledLockManager();
        const page = await openPage({ locks: manager.locks });
        page.createProject();
        page.edit('shared');
        await page.compactProject();
        page.edit('unsaved');
        const finish = await holdAfterListCommit(page, () => page.forkProjectBranch('first'));
        const forkId = page.branchState().activeBranchId;
        const second = await openPage({ locks: manager.locks });
        const requested = manager.nextRequest(BRANCH_TRANSITION_LOCK_NAME);
        const loading = second.loadCrdtProject();
        await requested;

        await expect(finish()).resolves.toBe('switched');
        await expect(loading).resolves.toBe(true);

        expect(second.recoveredBranches()).toEqual([]);
        expect(second.branchState().activeBranchId).toBe(forkId);
        expect(second.edits()).toEqual({ shared: true, unsaved: true });
    });

    it('recovers one branch with all saved content when a tab dies mid-switch', async () => {
        const { page, featureId } = await saveEditOnForkedBranch();
        await holdAfterListCommit(page, () => page.switchBranch('main'));

        // A dead tab's locks are released, so the next page's manager holds none.
        const reloaded = await reloadPage();

        const recoveredId = soleRecoveredBranch(reloaded);
        await expect(readEveryBranch(reloaded, ['main', featureId, recoveredId])).resolves.toEqual([
            { shared: true },
            { shared: true },
            { shared: true, featureFirst: true },
        ]);
    });

    it.each<[string, (page: Page) => Promise<unknown>]>([
        ['switch', (page) => page.switchBranch('main')],
        ['fork', (page) => page.forkProjectBranch('second')],
    ])('releases the transition lock when a %s fails partway', async (_name, transition) => {
        const manager = createControlledLockManager();
        const { page } = await saveEditOnForkedBranch({ locks: manager.locks });
        await page.failNextWrite();

        await expect(transition(page)).rejects.toThrow();

        await page.commitBranchList({ ...page.branchState(), activeBranchId: 'main' });
        const later = await reloadPage({ locks: manager.locks });
        soleRecoveredBranch(later);
    });

    it('requests no transition lock for a load without a mismatch', async () => {
        await saveEditOnForkedBranch();
        const manager = createControlledLockManager();

        await reloadPage({ locks: manager.locks });

        expect(manager.requestedNames).not.toContain(BRANCH_TRANSITION_LOCK_NAME);
    });

    it('rolls a failed switch back without asking for the transition lock again', async () => {
        const manager = createControlledLockManager();
        const { page } = await saveEditOnForkedBranch({ locks: manager.locks });
        const before = manager.requestedNames.filter((name) => name === BRANCH_TRANSITION_LOCK_NAME).length;
        await page.failNextWrite();

        await expect(page.switchBranch('main')).rejects.toThrow();

        const after = manager.requestedNames.filter((name) => name === BRANCH_TRANSITION_LOCK_NAME).length;
        expect(after - before).toBe(1);
    });

    /** Another tab's hold on the transition lock. */
    async function holdTransitionLock(locks: Pick<LockManager, 'request'>): Promise<() => void> {
        const held = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        void locks.request(BRANCH_TRANSITION_LOCK_NAME, async () => {
            held.resolve();
            await release.promise;
        });
        await held.promise;
        return release.resolve;
    }

    // Work that is free to go on does so through a few promise hops; a macrotask lets all of them run.
    const nextTask = () => new Promise((resolve) => setImmediate(resolve));

    it('finishes a waiting load before a switch of the same tab plans', async () => {
        const { featureId } = await crashBetweenListAndRoot();
        const manager = createControlledLockManager();
        const release = await holdTransitionLock(manager.locks);
        const page = await openPage({ locks: manager.locks });
        const requested = manager.nextRequest(BRANCH_TRANSITION_LOCK_NAME);
        const loading = page.loadCrdtProject();
        await requested;
        const switching = page.switchBranch('main');
        await nextTask();

        release();
        await expect(loading).resolves.toBe(true);
        await switching;

        const [recovered] = page.recoveredBranches();
        const recoveredId = recovered?.branchId ?? '';
        const reloaded = await reloadPage();
        expect(reloaded.branchState().activeBranchId).toBe('main');
        await expect(readEveryBranch(reloaded, [featureId, recoveredId, 'main'])).resolves.toEqual([
            { shared: true, featureFirst: true },
            { shared: true, mainOnly: true },
            { shared: true },
        ]);
    });

    it('finishes a waiting load before a fork of the same tab starts from it', async () => {
        const { featureId } = await crashBetweenListAndRoot();
        const manager = createControlledLockManager();
        const release = await holdTransitionLock(manager.locks);
        const page = await openPage({ locks: manager.locks });
        const requested = manager.nextRequest(BRANCH_TRANSITION_LOCK_NAME);
        const loading = page.loadCrdtProject();
        await requested;
        const forking = page.forkProjectBranch('later');
        await nextTask();

        release();
        await expect(loading).resolves.toBe(true);
        const forkId = await forking;

        const [recovered] = page.recoveredBranches();
        const recoveredId = recovered?.branchId ?? '';
        const reloaded = await reloadPage();
        expect(reloaded.branchState().activeBranchId).toBe(forkId);
        expect(listedIds(reloaded)).toEqual(['main', featureId, recoveredId, forkId]);
        expect(reloaded.branchState().branches.at(-1)?.sourceBranchId).toBe(recoveredId);
        await expect(readEveryBranch(reloaded, ['main', featureId, recoveredId, forkId])).resolves.toEqual([
            { shared: true },
            { shared: true, featureFirst: true },
            { shared: true, mainOnly: true },
            { shared: true, mainOnly: true },
        ]);
    });

    /** Hold the page's next load that reaches its branch-state wait. */
    function holdNextLoad(spy: { mockImplementationOnce: (held: () => Promise<void>) => unknown }) {
        const reached = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        spy.mockImplementationOnce(async () => {
            reached.resolve();
            await release.promise;
        });
        return { reached: reached.promise, release: release.resolve };
    }

    it('keeps a waiting switch behind a second load that starts while it waits on the first', async () => {
        const { featureId } = await saveEditOnForkedBranch();
        const manager = createControlledLockManager();
        const page = await reloadPage({ locks: manager.locks });
        const branchStateWait = vi.spyOn(page.branchStateAuthority, 'whenSettled');
        const first = holdNextLoad(branchStateWait);
        const second = holdNextLoad(branchStateWait);
        const firstLoad = page.loadCrdtProject();
        await first.reached;
        const requested = manager.nextRequest(BRANCH_TRANSITION_LOCK_NAME);
        const switching = page.switchBranch('main');
        await requested;
        await nextTask();
        const secondLoad = page.loadCrdtProject();

        first.release();
        await expect(firstLoad).resolves.toBe(false);
        await second.reached;
        await nextTask();

        expect(page.branchState().activeBranchId).toBe(featureId);
        expect(page.edits()).toEqual({ shared: true, featureFirst: true });
        second.release();
        await expect(secondLoad).resolves.toBe(true);
        await switching;
        const reloaded = await reloadPage();
        expect(reloaded.branchState().activeBranchId).toBe('main');
        await expect(readEveryBranch(reloaded, ['main', featureId])).resolves.toEqual([
            { shared: true },
            { shared: true, featureFirst: true },
        ]);
    });

    it.each<[string, (page: Page) => Promise<string>, Edits]>([
        ['switch', (page) => page.switchBranch('main').then(() => 'main'), { shared: true }],
        ['fork', (page) => page.forkProjectBranch('second'), { shared: true, featureFirst: true }],
    ])('adopts a %s another tab completed after this tab read the list', async (_name, transition, content) => {
        const manager = createControlledLockManager();
        const { page, featureId } = await saveEditOnForkedBranch({ locks: manager.locks });
        const second = await openPage({ locks: manager.locks });
        const activeId = await transition(page);
        expect(second.branchState().activeBranchId).toBe(featureId);

        await expect(second.loadCrdtProject()).resolves.toBe(true);

        expect(second.recoveredBranches()).toEqual([]);
        expect(second.branchState()).toEqual(page.branchState());
        expect(second.branchState().activeBranchId).toBe(activeId);
        expect(second.edits()).toEqual(content);
        await expect(second.storedLineage()).resolves.toBe(activeId);
    });

    /** Set up with real timers; the returned call is the transition under test. */
    type QuietTransition = () => Promise<() => Promise<unknown>>;

    it.each<[string, QuietTransition]>([
        [
            'an uncontended switch',
            async () => {
                const { page } = await saveEditOnForkedBranch();
                return () => page.switchBranch('main');
            },
        ],
        [
            'an uncontended fork',
            async () => {
                const { page } = await saveEditOnForkedBranch();
                return () => page.forkProjectBranch('second');
            },
        ],
        [
            'an uncontended disputed load',
            async () => {
                await crashBetweenListAndRoot();
                const page = await openPage();
                return () => page.loadCrdtProject();
            },
        ],
        [
            'a switch granted before the notice is due',
            async () => {
                const manager = createControlledLockManager();
                const { page } = await saveEditOnForkedBranch({ locks: manager.locks });
                const release = await holdTransitionLock(manager.locks);
                return async () => {
                    const requested = manager.nextRequest(BRANCH_TRANSITION_LOCK_NAME);
                    const switching = page.switchBranch('main');
                    await requested;
                    await vi.advanceTimersByTimeAsync(1_000);
                    release();
                    await switching;
                };
            },
        ],
    ])('shows no busy notice for %s', async (_name, arrange) => {
        const transition = await arrange();
        notifyUser.mockClear();
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

        await transition();
        await vi.advanceTimersByTimeAsync(10_000);

        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('hands a failed lock request to its caller, then requests again with no late busy notice', async () => {
        const manager = createControlledLockManager();
        const { page, featureId } = await saveEditOnForkedBranch({ locks: manager.locks });
        const failure = new DOMException('The lock request was aborted', 'AbortError');
        const request = vi.spyOn(manager.locks, 'request').mockImplementationOnce(() => Promise.reject(failure));
        notifyUser.mockClear();
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

        await expect(page.switchBranch('main')).rejects.toBe(failure);
        await vi.advanceTimersByTimeAsync(10_000);

        expect(request.mock.calls[0]?.[0]).toBe(BRANCH_TRANSITION_LOCK_NAME);
        expect(notifyUser).not.toHaveBeenCalled();
        expect(page.branchState().activeBranchId).toBe(featureId);
        const requested = manager.nextRequest(BRANCH_TRANSITION_LOCK_NAME);
        await page.switchBranch('main');
        await requested;
        expect(page.branchState().activeBranchId).toBe('main');
    });

    it('stores neither lineage nor documents while the list cannot be read', async () => {
        const { page: writer } = await saveEditOnForkedBranch();
        await writer.commitBranchList({ ...writer.branchState(), activeBranchId: 'main' });
        const page = await openPage();
        const records = await page.storedRecords();
        const unreadable = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
            throw new DOMException('Access is denied', 'SecurityError');
        });

        await expect(page.loadCrdtProject()).resolves.toBe(true);
        unreadable.mockRestore();

        expect(page.edits()).toEqual({ shared: true, featureFirst: true });
        await expect(page.storedRecords()).resolves.toEqual(records);
    });

    it('refuses a switch whose document write meets another lineage, and ends on what the reload chose', async () => {
        const { page, featureId } = await saveEditOnForkedBranch();
        const otherLineage = crypto.randomUUID();
        await page.raceNextWrites({ times: 1, rootLineage: otherLineage });

        await expect(page.switchBranch('main')).rejects.toThrow(/lineage/i);

        const saved = { shared: true, featureFirst: true };
        expect(soleRecoveredBranch(page)).toBe(otherLineage);
        expect(page.edits()).toEqual(saved);
        await page.persistCrdtProject();
        const reloaded = await reloadPage();
        expect(soleRecoveredBranch(reloaded)).toBe(otherLineage);
        expect(listedIds(reloaded)).toEqual(['main', featureId, otherLineage]);
        await expect(readEveryBranch(reloaded, ['main', featureId, otherLineage])).resolves.toEqual([
            { shared: true },
            { shared: true },
            saved,
        ]);
    });

    it('finishes a load that starts while a switch of the same tab is waiting', async () => {
        const { featureId } = await saveEditOnForkedBranch();
        const manager = createControlledLockManager();
        const page = await reloadPage({ locks: manager.locks });
        const release = await holdTransitionLock(manager.locks);
        const requested = manager.nextRequest(BRANCH_TRANSITION_LOCK_NAME);
        const switching = page.switchBranch('main');
        await requested;
        await page.storeRootLineage('main');
        const loading = page.loadCrdtProject();
        await nextTask();

        release();
        await expect(loading).resolves.toBe(true);
        await switching;

        const [recovered] = page.recoveredBranches();
        const recoveredId = recovered?.branchId ?? '';
        const reloaded = await reloadPage();
        await expect(readEveryBranch(reloaded, [featureId, recoveredId, 'main'])).resolves.toEqual([
            { shared: true },
            { shared: true, featureFirst: true },
            { shared: true },
        ]);
    });

    it('stores nothing and tells the user once while another tab holds the lock', async () => {
        await crashBetweenListAndRoot();
        const manager = createControlledLockManager();
        const release = await holdTransitionLock(manager.locks);
        const page = await openPage({ locks: manager.locks });
        const stored = await page.storedRecords();
        notifyUser.mockClear();
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const requested = manager.nextRequest(BRANCH_TRANSITION_LOCK_NAME);
        let settled = false;
        const loading = page.loadCrdtProject().finally(() => {
            settled = true;
        });
        await requested;

        await vi.advanceTimersByTimeAsync(1_999);
        expect(notifyUser).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(2);

        expect(settled).toBe(false);
        expect(notifyUser.mock.calls).toEqual([
            ['The project is busy in another tab. This tab will continue when it finishes.', 'info'],
        ]);
        vi.useRealTimers();
        await expect(page.storedRecords()).resolves.toEqual(stored);
        release();
        await expect(loading).resolves.toBe(true);
        soleRecoveredBranch(page);
    });

    it('still recovers a disputed root when there is no lock manager', async () => {
        await crashBetweenListAndRoot();

        const page = await reloadPage({ locks: null });

        const recoveredId = soleRecoveredBranch(page);
        await expect(page.storedLineage()).resolves.toBe(recoveredId);
    });

    it('makes a second tab queue its switch until the first one settles', async () => {
        const manager = createControlledLockManager();
        const { page, featureId } = await saveEditOnForkedBranch({ locks: manager.locks });
        const second = await reloadPage({ locks: manager.locks });
        page.edit('unsaved');
        second.edit('unsavedInSecond');
        const finish = await holdAfterListCommit(page, () => page.switchBranch('main'));
        const stored = await second.storedRecords();
        const list = JSON.stringify(window.localStorage);
        const requested = manager.nextRequest(BRANCH_TRANSITION_LOCK_NAME);
        const queued = second.switchBranch('main').then(
            () => 'switched',
            (error: unknown) => String(error)
        );
        await requested;
        await nextTask();

        await expect(second.storedRecords()).resolves.toEqual(stored);
        expect(JSON.stringify(window.localStorage)).toBe(list);
        expect(second.branchState().activeBranchId).toBe(featureId);
        await expect(finish()).resolves.toBe('switched');
        await queued;

        const reloaded = await reloadPage();
        const [main, fork] = await readEveryBranch(reloaded, ['main', featureId]);
        expect(main).toEqual({ shared: true });
        // Saved content and the first tab's edit; the second tab's unsaved one is not claimed.
        expect(fork).toMatchObject({ shared: true, featureFirst: true, unsaved: true });
    });

    it.each<[string, (owner: Page) => Promise<void>]>([
        [
            'a live collaboration session',
            async (owner) => {
                const begun = await owner.branchStateAuthority.beginSession();
                if (begun.status !== 'begun') {
                    throw new Error(`Expected a session: ${begun.reason}`);
                }
                await owner.branchStateAuthority.projectSession(begun.handle, {
                    ...owner.branchState(),
                    activeBranchId: 'main',
                });
            },
        ],
        [
            'a live project reset',
            async (owner) => {
                await owner.commitBranchList({ ...owner.branchState(), activeBranchId: 'main' });
                const { authority } = await owner.readSnapshot();
                const begun = await owner.branchStateAuthority.beginReset({
                    old: authority,
                    target: { ...authority, epoch: 'replacement' },
                    intended: owner.branchState(),
                });
                expect(begun.status).toBe('begun');
            },
        ],
    ])('writes nothing for a mismatch under %s, and the owner can still save', async (_name, takeList) => {
        const manager = createControlledLockManager();
        const { page: owner, featureId } = await saveEditOnForkedBranch({ locks: manager.locks });
        await takeList(owner);
        const second = await openPage({ locks: manager.locks });
        const stored = await second.storedRecords();
        const list = JSON.stringify(window.localStorage);
        const requestsBefore = manager.requestedNames.length;

        await expect(second.loadCrdtProject()).resolves.toBe(true);

        expect(second.branchState().activeBranchId).toBe(featureId);
        await expect(second.storedRecords()).resolves.toEqual(stored);
        expect(JSON.stringify(window.localStorage)).toBe(list);
        expect(manager.requestedNames.slice(requestsBefore)).not.toContain(BRANCH_TRANSITION_LOCK_NAME);
        owner.edit('ownerAfter');
        await expect(owner.persistCrdtProject()).resolves.toBeUndefined();
    });
});

describe('multi-tab detached persistence, lock ordering, and rollback edit preservation (#8974)', () => {
    beforeAll(async () => {
        await import('../loadCrdtProject');
        await import('../crdtBranching/switchBranch');
    }, 30_000);

    beforeEach(() => {
        notifyUser.mockClear();
        window.localStorage.clear();
        vi.stubGlobal('indexedDB', new IDBFactory());
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        window.localStorage.clear();
    });

    const nextTask = () => new Promise((resolve) => setImmediate(resolve));

    function readDurableBranchNames(): string[] {
        const raw: unknown = JSON.parse(window.localStorage.getItem('sourdaw-branch-state') ?? 'null');
        if (typeof raw !== 'object' || raw === null || !('current' in raw)) {
            throw new TypeError('Expected stored branch envelope');
        }
        const current = raw.current;
        if (typeof current !== 'object' || current === null || !('branches' in current)) {
            throw new TypeError('Expected stored branch list');
        }
        if (!Array.isArray(current.branches)) {
            throw new TypeError('Expected stored branches array');
        }
        return current.branches.map((branch: unknown) => {
            if (
                typeof branch !== 'object' ||
                branch === null ||
                !('name' in branch) ||
                typeof branch.name !== 'string'
            ) {
                throw new TypeError('Expected stored branch record with name');
            }
            return branch.name;
        });
    }

    async function readDocEditsFromDisk(page: Page, docId: string): Promise<Edits> {
        const { bundle } = await page.readSnapshot();
        const bytes = bundle.get(docId);
        if (!bytes) {
            throw new Error(`Expected stored document ${docId}`);
        }
        let doc = load<ProjectRoot>(bytes);
        const prefix = `${docId}:incremental:`;
        const incrementalKeys = Array.from(bundle.keys())
            .filter((key) => key.startsWith(prefix))
            .toSorted(compareIncrementalKeys);
        for (const key of incrementalKeys) {
            const chunk = bundle.get(key);
            if (chunk) {
                doc = loadIncremental(doc, chunk);
            }
        }
        return doc.edits;
    }

    it.each(['incremental', 'compact'] as const)(
        'keeps saving an open tab into its own branch (%s) after another tab switches away, notifying once',
        async (mode) => {
            const manager = createControlledLockManager();
            const { page: tabA, featureId } = await saveEditOnForkedBranch({ locks: manager.locks });
            const tabB = await reloadPage({ locks: manager.locks });

            await tabB.switchBranch('main');
            tabB.edit('mainAfterSwitch');
            await tabB.persistCrdtProject();

            tabA.edit('openTabEdit1');
            await (mode === 'compact' ? tabA.compactProject() : tabA.persistCrdtProject());
            tabA.edit('openTabEdit2');
            await (mode === 'compact' ? tabA.compactProject() : tabA.persistCrdtProject());

            await expect(tabA.storedLineage()).resolves.toBe('main');
            await expect(readDocEditsFromDisk(tabB, 'root')).resolves.toEqual({ shared: true, mainAfterSwitch: true });
            await expect(readDocEditsFromDisk(tabB, `branch_${featureId}`)).resolves.toEqual({
                shared: true,
                featureFirst: true,
                openTabEdit1: true,
                openTabEdit2: true,
            });
            expect(
                notifyUser.mock.calls.filter(
                    ([message, level]) => level === 'warning' && String(message).includes('Another tab changed')
                )
            ).toHaveLength(1);
        }
    );

    it('keeps saving an open Main tab into branch_main after another tab performs the first fork', async () => {
        const manager = createControlledLockManager();
        const tabA = await openPage({ locks: manager.locks });
        tabA.createProject();
        tabA.edit('shared');
        await tabA.compactProject();
        const tabB = await reloadPage({ locks: manager.locks });

        const featureId = await tabB.forkProjectBranch('feature');
        tabB.edit('featureEdit');
        await tabB.persistCrdtProject();

        tabA.edit('mainAfterFork');
        await tabA.persistCrdtProject();

        await expect(tabA.storedLineage()).resolves.toBe(featureId);
        await expect(readDocEditsFromDisk(tabB, 'root')).resolves.toEqual({ shared: true, featureEdit: true });
        await expect(readDocEditsFromDisk(tabB, 'branch_main')).resolves.toEqual({
            shared: true,
            mainAfterFork: true,
        });
    });

    it('saves into a newly registered recovery branch when another tab switches away and deletes the open branch', async () => {
        const manager = createControlledLockManager();
        const { page: tabA, featureId } = await saveEditOnForkedBranch({ locks: manager.locks });
        const tabB = await reloadPage({ locks: manager.locks });

        await tabB.switchBranch('main');
        await tabB.deleteBranch(featureId);

        tabA.edit('savedAfterDelete1');
        await tabA.persistCrdtProject();
        tabA.edit('savedAfterDelete2');
        await tabA.persistCrdtProject();

        const reloaded = await reloadPage({ locks: manager.locks });
        expect(reloaded.branchState().activeBranchId).toBe('main');
        const recovery = reloaded.branchState().branches.filter((branch) => branch.name === 'feature (recovered)');
        expect(recovery).toHaveLength(1);
        await expect(readDocEditsFromDisk(reloaded, recovery[0]!.rootDocId)).resolves.toEqual({
            shared: true,
            featureFirst: true,
            savedAfterDelete1: true,
            savedAfterDelete2: true,
        });
        expect(
            notifyUser.mock.calls.filter(
                ([message, level]) => level === 'warning' && String(message).includes('removed this branch')
            )
        ).toHaveLength(1);
    });

    it('keeps saving an open tab after another tab loads and stores a recovered branch lineage', async () => {
        const manager = createControlledLockManager();
        const { page: tabA, featureId } = await saveEditOnMainSinceItsSnapshot();
        const tabB = await reloadPage({ locks: manager.locks });
        await tabB.commitBranchList({ ...tabB.branchState(), activeBranchId: featureId });
        await tabB.loadCrdtProject();
        const recoveredId = soleRecoveredBranch(tabB);
        await expect(tabB.storedLineage()).resolves.toBe(recoveredId);

        tabA.edit('mainAfterOtherTabRecovered');
        await tabA.persistCrdtProject();

        await expect(tabA.storedLineage()).resolves.toBe(recoveredId);
        await expect(readDocEditsFromDisk(tabB, 'branch_main')).resolves.toEqual({
            shared: true,
            mainOnly: true,
            mainAfterOtherTabRecovered: true,
        });
    });

    it('reunites into durable root when another tab switches back to the detached branch', async () => {
        const manager = createControlledLockManager();
        const { page: tabA, featureId } = await saveEditOnForkedBranch({ locks: manager.locks });
        const tabB = await reloadPage({ locks: manager.locks });

        await tabB.switchBranch('main');
        tabA.edit('detachedEdit');
        await tabA.persistCrdtProject();

        const tabC = await reloadPage({ locks: manager.locks });
        await tabC.switchBranch(featureId);
        tabC.edit('remoteAfterReturn');
        await tabC.persistCrdtProject();

        tabA.edit('reunitedEdit');
        await tabA.persistCrdtProject();

        await expect(tabA.storedLineage()).resolves.toBe(featureId);
        await expect(readDocEditsFromDisk(tabA, 'root')).resolves.toEqual({
            shared: true,
            featureFirst: true,
            detachedEdit: true,
            remoteAfterReturn: true,
            reunitedEdit: true,
        });
    });

    it('keeps saving detached when a full-storage recovered load is overtaken by another tab', async () => {
        const manager = createControlledLockManager();
        const { page: tabA, featureId } = await saveEditOnMainSinceItsSnapshot();
        await tabA.commitBranchList({ ...tabA.branchState(), activeBranchId: featureId });

        const tabB = await openPage({ locks: manager.locks });
        const allowTabBWrites = await tabB.blockAllWrites();
        await expect(tabB.loadCrdtProject()).resolves.toBe(true);
        allowTabBWrites();
        soleRecoveredBranch(tabB);

        await tabA.loadCrdtProject();
        const otherRecoveredId = soleRecoveredBranch(tabA);
        await expect(tabA.storedLineage()).resolves.toBe(otherRecoveredId);

        tabB.edit('unsavedFromFullStorageRecovered');
        await tabB.persistCrdtProject();

        const reloaded = await reloadPage({ locks: manager.locks });
        const recoveredBranches = reloaded
            .branchState()
            .branches.filter((branch) => branch.name.startsWith('Recovered branch'));
        expect(recoveredBranches).toHaveLength(2);
        const otherBranch = recoveredBranches.find((branch) => branch.branchId === otherRecoveredId);
        const tabBRecovery = recoveredBranches.find((branch) => branch.branchId !== otherRecoveredId);
        expect(otherBranch).toBeDefined();
        expect(tabBRecovery).toBeDefined();
        await expect(readDocEditsFromDisk(reloaded, 'root')).resolves.toEqual({ shared: true, mainOnly: true });
        await expect(readDocEditsFromDisk(reloaded, tabBRecovery!.rootDocId)).resolves.toEqual({
            shared: true,
            mainOnly: true,
            unsavedFromFullStorageRecovered: true,
        });
    });

    it('keeps detached reunion safe for other branches on later saves and compactions', async () => {
        const manager = createControlledLockManager();
        const tabA = await openPage({ locks: manager.locks });
        tabA.createProject();
        tabA.edit('shared');
        await tabA.compactProject();
        const tabB = await reloadPage({ locks: manager.locks });

        const featureId = await tabB.forkProjectBranch('feature');
        tabB.edit('featureEditByB');
        await tabB.persistCrdtProject();

        // Tab A saves while Tab B is on Feature, entering detached mode on branch_main.
        tabA.edit('detachedOnMain');
        await tabA.persistCrdtProject();

        // Tab C switches back to Main so durable rootLineage is 'main' again.
        const tabC = await reloadPage({ locks: manager.locks });
        await tabC.switchBranch('main');

        // First save reunites into durable root; second save/compaction must NOT drop branch_feature.
        tabA.edit('reunitedE1');
        await tabA.persistCrdtProject();
        tabA.edit('reunitedE2');
        await tabA.compactProject();

        await expect(readDocEditsFromDisk(tabA, 'root')).resolves.toEqual({
            shared: true,
            detachedOnMain: true,
            reunitedE1: true,
            reunitedE2: true,
        });
        await expect(readDocEditsFromDisk(tabA, `branch_${featureId}`)).resolves.toEqual({
            shared: true,
            featureEditByB: true,
        });
    });

    it('keeps detached root-only persistence after a direct reunion during the initial conflict retry', async () => {
        const manager = createControlledLockManager();
        const tabA = await openPage({ locks: manager.locks });
        tabA.createProject();
        tabA.edit('shared');
        await tabA.compactProject();
        const tabB = await reloadPage({ locks: manager.locks });

        const featureId = await tabB.forkProjectBranch('feature');
        tabB.edit('featureEditByB');
        await tabB.compactProject();

        // First readwrite tx conflicts on featureId -> enters persistDetachedRoot with detachedTarget === null.
        // Second readwrite tx sees lineage flipped back to 'main' -> direct reunion without onTargetResolved.
        await tabA.raceNextWrites({ times: 1, skip: 1, rootLineage: 'main' });

        tabA.edit('reunitedDirectlyE1');
        await tabA.persistCrdtProject();

        // Subsequent compaction must still preserve branch_feature instead of overwriting IDB with stale root-only state.
        tabA.edit('reunitedDirectlyE2');
        await tabA.compactProject();

        await expect(readDocEditsFromDisk(tabA, 'root')).resolves.toEqual({
            shared: true,
            featureEditByB: true,
            reunitedDirectlyE1: true,
            reunitedDirectlyE2: true,
        });
        await expect(readDocEditsFromDisk(tabA, `branch_${featureId}`)).resolves.toEqual({
            shared: true,
        });
    });

    it('rolls back cleanly without poisoning or corrupting recovery when branching from detached recovery', async () => {
        const manager = createControlledLockManager();
        const { page: tabA, featureId } = await saveEditOnForkedBranch({ locks: manager.locks });
        const tabB = await reloadPage({ locks: manager.locks });
        await tabA.switchBranch('main');
        await tabA.deleteBranch(featureId);

        tabB.edit('detachedBeforeBranch');
        const allowWrites = await tabB.blockAllWrites();
        await expect(tabB.switchBranch('main')).rejects.toThrow('conflict');
        allowWrites();

        tabB.edit('detachedBeforeSecondSwitch');
        await expect(tabB.switchBranch('main')).rejects.toThrow(/lineage/i);

        const recovery = tabB.branchState().branches.filter((branch) => branch.name === 'feature (recovered)');
        expect(recovery).toHaveLength(1);
        expect(tabB.branchState().activeBranchId).toBe('main');
        await expect(readDocEditsFromDisk(tabB, recovery[0]!.rootDocId)).resolves.toEqual({
            shared: true,
            featureFirst: true,
            detachedBeforeBranch: true,
            detachedBeforeSecondSwitch: true,
        });
        // Not poisoned: follow-up save on Main succeeds.
        tabB.edit('mainAfterRecovery');
        await expect(tabB.persistCrdtProject()).resolves.toBeUndefined();
    });

    it('reuses the existing detached recovery branch across a subsequent refused switch', async () => {
        const manager = createControlledLockManager();
        const { page: tabA, featureId } = await saveEditOnForkedBranch({ locks: manager.locks });
        const tabB = await reloadPage({ locks: manager.locks });
        await tabB.switchBranch('main');
        await tabB.deleteBranch(featureId);

        tabA.edit('e1');
        await tabA.persistCrdtProject();
        tabA.edit('e2');
        await tabA.persistCrdtProject();

        tabA.edit('e3');
        await expect(tabA.switchBranch('main')).rejects.toThrow(/lineage/i);

        const reloaded = await reloadPage({ locks: manager.locks });
        const recoveries = reloaded.branchState().branches.filter((branch) => branch.name === 'feature (recovered)');
        expect(recoveries).toHaveLength(1);
        await expect(readDocEditsFromDisk(reloaded, recoveries[0]!.rootDocId)).resolves.toEqual({
            shared: true,
            featureFirst: true,
            e1: true,
            e2: true,
            e3: true,
        });
    });

    it.each([false, true])(
        'keeps one recovered branch and unsaved edit when switch fails write-failed after full-storage load (idbStillFull=%s)',
        async (idbStillFull) => {
            await crashBetweenListAndRoot();
            const page = await openPage();
            const allowIdb = await page.blockAllWrites();
            await expect(page.loadCrdtProject()).resolves.toBe(true);
            const recoveredId = soleRecoveredBranch(page);
            if (!idbStillFull) {
                allowIdb();
            }

            page.edit('unsavedAfterFullLoad');
            const fullList = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
                throw new DOMException('Storage is full', 'QuotaExceededError');
            });
            await expect(page.switchBranch('main')).rejects.toThrow('write-failed');
            fullList.mockRestore();
            if (idbStillFull) {
                allowIdb();
            }

            expect(soleRecoveredBranch(page)).toBe(recoveredId);
            expect(page.edits()).toEqual({
                shared: true,
                mainOnly: true,
                unsavedAfterFullLoad: true,
            });
            await page.persistCrdtProject();
            const reloaded = await reloadPage();
            expect(soleRecoveredBranch(reloaded)).toBe(recoveredId);
            expect(reloaded.edits()).toEqual({
                shared: true,
                mainOnly: true,
                unsavedAfterFullLoad: true,
            });
        }
    );

    it('preserves both tabs edits when a lockless save lands between list commit and document save', async () => {
        const manager = createControlledLockManager();
        const { page: tabA, featureId } = await saveEditOnForkedBranch({ locks: manager.locks });
        const tabB = await reloadPage({ locks: null });
        tabA.edit('unsavedA');

        const finishA = await holdAfterListCommit(tabA, () => tabA.switchBranch('main'));
        tabB.edit('savedByB');
        await tabB.persistCrdtProject();

        const result = await finishA();
        expect(result).not.toBe('switched');

        expect(tabA.branchState().activeBranchId).toBe(featureId);
        expect(tabA.edits()).toEqual({
            shared: true,
            featureFirst: true,
            unsavedA: true,
            savedByB: true,
        });
        await tabA.persistCrdtProject();
        await expect(readDocEditsFromDisk(tabA, 'root')).resolves.toEqual({
            shared: true,
            featureFirst: true,
            unsavedA: true,
            savedByB: true,
        });
    });

    it('waits for an in-flight branch transition before running another tab ordinary save', async () => {
        const manager = createControlledLockManager();
        const { page: tabA, featureId } = await saveEditOnForkedBranch({ locks: manager.locks });
        const tabB = await reloadPage({ locks: manager.locks });
        const finish = await holdAfterListCommit(tabA, () => tabA.switchBranch('main'));

        tabB.edit('editDuringSwitch');
        const requested = manager.nextRequest(BRANCH_TRANSITION_LOCK_NAME);
        let saveFinished = false;
        const tabBSave = tabB.persistCrdtProject().then(() => {
            saveFinished = true;
            return undefined;
        });
        await requested;
        await nextTask();
        expect(saveFinished).toBe(false);

        await expect(finish()).resolves.toBe('switched');
        await tabBSave;
        expect(saveFinished).toBe(true);

        await expect(readDocEditsFromDisk(tabA, `branch_${featureId}`)).resolves.toEqual({
            shared: true,
            featureFirst: true,
            editDuringSwitch: true,
        });
        await expect(readDocEditsFromDisk(tabA, 'root')).resolves.toEqual({ shared: true });
    });

    it('preserves unsaved edits from both tabs when two tabs switch concurrently', async () => {
        const manager = createControlledLockManager();
        const { page: tabA, featureId } = await saveEditOnForkedBranch({ locks: manager.locks });
        const tabB = await reloadPage({ locks: manager.locks });
        tabA.edit('unsavedA');
        tabB.edit('unsavedB');

        const finishA = await holdAfterListCommit(tabA, () => tabA.switchBranch('main'));
        const tabBSwitch = tabB.switchBranch('main').then(
            () => 'switched',
            (error: unknown) => String(error)
        );
        await expect(finishA()).resolves.toBe('switched');
        await expect(tabBSwitch).resolves.toContain('conflict');

        await expect(readDocEditsFromDisk(tabA, 'root')).resolves.toEqual({ shared: true });
        await expect(readDocEditsFromDisk(tabA, `branch_${featureId}`)).resolves.toEqual({
            shared: true,
            featureFirst: true,
            unsavedA: true,
            unsavedB: true,
        });
    });

    it('saves unsaved edits to a visible recovery branch when a refused switch loses its outgoing branch', async () => {
        const manager = createControlledLockManager();
        const { page: tabA, featureId } = await saveEditOnForkedBranch({ locks: manager.locks });
        const tabB = await reloadPage({ locks: manager.locks });
        await tabA.switchBranch('main');
        await tabA.deleteBranch(featureId);

        tabB.edit('unsavedBeforeDeletedConflict');
        await expect(tabB.switchBranch('main')).rejects.toThrow('conflict');

        const recovery = tabB.branchState().branches.filter((branch) => branch.name === 'feature (recovered)');
        expect(recovery).toHaveLength(1);
        expect(tabB.branchState().activeBranchId).toBe('main');
        await expect(readDocEditsFromDisk(tabB, recovery[0]!.rootDocId)).resolves.toEqual({
            shared: true,
            featureFirst: true,
            unsavedBeforeDeletedConflict: true,
        });
    });

    it('keeps unsaved edits dirty and restores undo when switchBranch fails on full storage', async () => {
        const { page, featureId } = await saveEditOnForkedBranch();
        page.edit('unsavedEdit');
        page.pushUndoEntry(
            'edit',
            () => {},
            () => {}
        );
        const undoBefore = page.captureUndoHistory();
        await page.failNextWrite();

        await expect(page.switchBranch('main')).rejects.toThrow();

        expect(page.branchState().activeBranchId).toBe(featureId);
        expect(page.edits()).toEqual({ shared: true, featureFirst: true, unsavedEdit: true });
        expect(page.captureUndoHistory().past.map((entry) => entry.id)).toEqual(
            undoBefore.past.map((entry) => entry.id)
        );
        await page.persistCrdtProject();
        const reloaded = await reloadPage();
        expect(reloaded.edits()).toEqual({ shared: true, featureFirst: true, unsavedEdit: true });
    });

    it('keeps unsaved edits dirty when forkProjectBranch fails on full storage', async () => {
        const { page, featureId } = await saveEditOnForkedBranch();
        page.edit('unsavedBeforeFork');
        await page.failNextWrite();

        await expect(page.forkProjectBranch('second')).rejects.toThrow();

        expect(page.branchState().activeBranchId).toBe(featureId);
        expect(page.edits()).toEqual({ shared: true, featureFirst: true, unsavedBeforeFork: true });
        await page.persistCrdtProject();
        const reloaded = await reloadPage();
        expect(reloaded.edits()).toEqual({ shared: true, featureFirst: true, unsavedBeforeFork: true });
    });

    it('keeps unsaved edits detached in memory when both conflict and full storage occur during rollback', async () => {
        const manager = createControlledLockManager();
        const { page: tabA, featureId } = await saveEditOnForkedBranch({ locks: manager.locks });
        const tabB = await reloadPage({ locks: manager.locks });
        await tabA.switchBranch('main');

        tabB.edit('survivesConflictAndFull');
        const allowWrites = await tabB.blockAllWrites();
        await expect(tabB.switchBranch('main')).rejects.toThrow('conflict');
        allowWrites();

        expect(tabB.edits()).toEqual({
            shared: true,
            featureFirst: true,
            survivesConflictAndFull: true,
        });
        expect(
            notifyUser.mock.calls.some(
                ([message, level]) => level === 'warning' && String(message).includes('Storage is full')
            )
        ).toBe(true);

        await tabB.persistCrdtProject();
        await expect(readDocEditsFromDisk(tabA, `branch_${featureId}`)).resolves.toEqual({
            shared: true,
            featureFirst: true,
            survivesConflictAndFull: true,
        });
    });

    it.each<[string, (page: Page) => Promise<unknown>]>([
        ['switch', (page) => page.switchBranch('main')],
        ['fork', (page) => page.forkProjectBranch('second')],
        ['preview', (page) => page.createPreviewBranch()],
    ])(
        'leaves exactly one recovered branch when storage stays full through disputed load and failed %s',
        async (_kind, transition) => {
            await crashBetweenListAndRoot();
            const page = await openPage();
            const allowWrites = await page.blockAllWrites();
            await expect(page.loadCrdtProject()).resolves.toBe(true);
            soleRecoveredBranch(page);

            await expect(transition(page)).rejects.toThrow();

            // Durable branch list must not hold the unstored recovered branch.
            expect(readDurableBranchNames().filter((name) => name === 'Recovered branch')).toHaveLength(0);

            // Reload while storage is still full: still 0 durable entries and edits intact.
            const stillFullReload = await openPage();
            const allowStillFullWrites = await stillFullReload.blockAllWrites();
            await expect(stillFullReload.loadCrdtProject()).resolves.toBe(true);
            soleRecoveredBranch(stillFullReload);
            expect(stillFullReload.edits()).toEqual({ shared: true, mainOnly: true });
            expect(readDurableBranchNames().filter((name) => name === 'Recovered branch')).toHaveLength(0);
            allowStillFullWrites();
            allowWrites();

            // Next load once storage frees up lists exactly one recovered branch.
            const reloaded = await reloadPage();
            soleRecoveredBranch(reloaded);
            expect(reloaded.recoveredBranches()).toHaveLength(1);
            expect(reloaded.edits()).toEqual({ shared: true, mainOnly: true });
        }
    );

    it('preserves fork root lineage across a withdrawn load', async () => {
        const { page, featureId } = await saveEditOnForkedBranch();
        notifyUser.mockClear();

        await expect(page.loadCrdtProject({ shouldCommit: () => false })).resolves.toBe(false);

        expect(page.heldRootLineage()).toBe(featureId);
        page.edit('afterWithdrawnLoad');
        await expect(page.persistCrdtProject()).resolves.toBeUndefined();

        expect(notifyUser).not.toHaveBeenCalled();
        await expect(readDocEditsFromDisk(page, 'branch_main')).resolves.toEqual({ shared: true });
        const reloaded = await reloadPage();
        expect(reloaded.branchState().activeBranchId).toBe(featureId);
        expect(reloaded.edits()).toEqual({ shared: true, featureFirst: true, afterWithdrawnLoad: true });
    });

    it('preserves fork root lineage across a failed load read', async () => {
        const { page, featureId } = await saveEditOnForkedBranch();
        notifyUser.mockClear();
        await page.failNextRead();

        await expect(page.loadCrdtProject()).rejects.toThrow('Storage read failed');

        expect(page.heldRootLineage()).toBe(featureId);
        page.edit('afterFailedLoad');
        await expect(page.persistCrdtProject()).resolves.toBeUndefined();

        expect(notifyUser).not.toHaveBeenCalled();
        await expect(readDocEditsFromDisk(page, 'branch_main')).resolves.toEqual({ shared: true });
        const reloaded = await reloadPage();
        expect(reloaded.branchState().activeBranchId).toBe(featureId);
        expect(reloaded.edits()).toEqual({ shared: true, featureFirst: true, afterFailedLoad: true });
    });

    it('adopts the installed fork lineage synchronously before observers and post-install settle run', async () => {
        const { featureId } = await saveEditOnForkedBranch();
        const page = await openPage();
        let lineageInObserver: string | undefined;
        let lineageInSettle: string | undefined;
        const unsubscribe = page.onRootInstallation(() => {
            lineageInObserver = page.heldRootLineage();
        });
        const originalWhenSettled = page.branchStateAuthority.whenSettled.bind(page.branchStateAuthority);
        const settleSpy = vi.spyOn(page.branchStateAuthority, 'whenSettled').mockImplementation(async () => {
            lineageInSettle = page.heldRootLineage();
            await originalWhenSettled();
        });

        try {
            await expect(page.loadCrdtProject()).resolves.toBe(true);
        } finally {
            settleSpy.mockRestore();
            unsubscribe();
        }

        expect(lineageInObserver).toBe(featureId);
        expect(lineageInSettle).toBe(featureId);
        expect(page.heldRootLineage()).toBe(featureId);
    });

    it('keeps the installed fork lineage when shouldCommit flips false after loadAll installs it', async () => {
        const { featureId } = await saveEditOnForkedBranch();
        const page = await openPage();
        notifyUser.mockClear();
        let allowCommit = true;
        const unsubscribe = page.onRootInstallation(() => {
            allowCommit = false;
        });

        try {
            await expect(page.loadCrdtProject({ shouldCommit: () => allowCommit })).resolves.toBe(false);
        } finally {
            unsubscribe();
        }

        expect(page.heldRootLineage()).toBe(featureId);
        page.edit('afterPostInstallWithdraw');
        await expect(page.persistCrdtProject()).resolves.toBeUndefined();

        expect(notifyUser).not.toHaveBeenCalled();
        await expect(readDocEditsFromDisk(page, 'branch_main')).resolves.toEqual({ shared: true });
        const reloaded = await reloadPage();
        expect(reloaded.branchState().activeBranchId).toBe(featureId);
        expect(reloaded.edits()).toEqual({ shared: true, featureFirst: true, afterPostInstallWithdraw: true });
    });

    it.each<[string, (page: Page) => Promise<void>]>([
        [
            'withdrawn',
            async (tabA) => {
                await expect(tabA.loadCrdtProject({ shouldCommit: () => false })).resolves.toBe(false);
            },
        ],
        [
            'failed',
            async (tabA) => {
                await tabA.failNextRead();
                await expect(tabA.loadCrdtProject()).rejects.toThrow('Storage read failed');
            },
        ],
    ])(
        'preserves detached recovery target across a %s load without duplicating recovery branches',
        async (_mode, runUncommittedLoad) => {
            const manager = createControlledLockManager();
            const { page: tabA, featureId } = await saveEditOnForkedBranch({ locks: manager.locks });
            const tabB = await reloadPage({ locks: manager.locks });
            await tabB.switchBranch('main');
            await tabB.deleteBranch(featureId);

            tabA.edit('detachedFirst');
            await tabA.persistCrdtProject();
            expect(tabA.isDetachedFromDurableRoot()).toBe(true);

            await runUncommittedLoad(tabA);

            expect(tabA.isDetachedFromDurableRoot()).toBe(true);
            expect(tabA.heldRootLineage()).toBe(featureId);
            tabA.edit('detachedSecond');
            await tabA.persistCrdtProject();

            const reloaded = await reloadPage({ locks: manager.locks });
            const recoveries = reloaded
                .branchState()
                .branches.filter((branch) => branch.name === 'feature (recovered)');
            expect(recoveries).toHaveLength(1);
            await expect(readDocEditsFromDisk(reloaded, recoveries[0]!.rootDocId)).resolves.toEqual({
                shared: true,
                featureFirst: true,
                detachedFirst: true,
                detachedSecond: true,
            });
        }
    );

    it.each<[string, (page: Page) => Promise<void>]>([
        [
            'withdrawn',
            async (page) => {
                await expect(page.loadCrdtProject({ shouldCommit: () => false })).resolves.toBe(false);
            },
        ],
        [
            'failed',
            async (page) => {
                await page.failNextRead();
                await expect(page.loadCrdtProject()).rejects.toThrow('Storage read failed');
            },
        ],
    ])(
        'preserves pending root lineage relabel across a %s load until storage recovers',
        async (_mode, runUncommittedLoad) => {
            await crashBetweenListAndRoot();
            const page = await openPage();
            const allowWrites = await page.blockAllWrites();
            await expect(page.loadCrdtProject()).resolves.toBe(true);
            const recoveredId = soleRecoveredBranch(page);
            expect(page.hasPendingRootLineage()).toBe(true);
            expect(page.heldRootLineage()).toBe(recoveredId);

            await runUncommittedLoad(page);

            expect(page.hasPendingRootLineage()).toBe(true);
            expect(page.heldRootLineage()).toBe(recoveredId);
            allowWrites();

            await expect(page.persistCrdtProject()).resolves.toBeUndefined();
            expect(page.hasPendingRootLineage()).toBe(false);
            await expect(page.storedLineage()).resolves.toBe(recoveredId);

            const reloaded = await reloadPage();
            expect(soleRecoveredBranch(reloaded)).toBe(recoveredId);
            expect(reloaded.edits()).toEqual({ shared: true, mainOnly: true });
        }
    );

    it('preserves fork root lineage across an empty-IDB load', async () => {
        const { page, featureId } = await saveEditOnForkedBranch();
        await page.clearRecords();

        await expect(page.loadCrdtProject()).resolves.toBe(false);

        expect(page.heldRootLineage()).toBe(featureId);
        page.edit('afterEmptyIdbLoad');
        await expect(page.persistCrdtProject()).resolves.toBeUndefined();

        await expect(page.storedLineage()).resolves.toBe(featureId);
        const reloaded = await reloadPage();
        expect(reloaded.branchState().activeBranchId).toBe(featureId);
        expect(reloaded.edits()).toEqual({ shared: true, featureFirst: true, afterEmptyIdbLoad: true });
    });

    it('restores fork lineage when switchBranch write fails and rollback IDB read also throws', async () => {
        const { page, featureId } = await saveEditOnForkedBranch();
        await page.failNextWrite();
        await page.failNextRead();

        await expect(page.switchBranch('main')).rejects.toThrow();

        expect(page.heldRootLineage()).toBe(featureId);
        page.edit('afterDoubleFailureRollback');
        await expect(page.persistCrdtProject()).resolves.toBeUndefined();

        await expect(page.storedLineage()).resolves.toBe(featureId);
        await expect(readDocEditsFromDisk(page, 'branch_main')).resolves.toEqual({ shared: true });
        const reloaded = await reloadPage();
        expect(reloaded.branchState().activeBranchId).toBe(featureId);
        expect(reloaded.edits()).toEqual({ shared: true, featureFirst: true, afterDoubleFailureRollback: true });
    });

    it('restores fork lineage when switchBranch fails after IDB records are cleared', async () => {
        const { page, featureId } = await saveEditOnForkedBranch();
        await page.clearRecords();
        await page.loadCrdtProject();
        await page.failNextWrite();

        await expect(page.switchBranch('main')).rejects.toThrow();

        expect(page.heldRootLineage()).toBe(featureId);
        page.edit('afterEmptyRollback');
        await expect(page.persistCrdtProject()).resolves.toBeUndefined();

        await expect(page.storedLineage()).resolves.toBe(featureId);
        const reloaded = await reloadPage();
        expect(reloaded.branchState().activeBranchId).toBe(featureId);
        expect(reloaded.edits()).toEqual({ shared: true, featureFirst: true, afterEmptyRollback: true });
    });

    it('keeps detached state and fork lineage across an empty-IDB load', async () => {
        const manager = createControlledLockManager();
        const { page: tabA, featureId } = await saveEditOnForkedBranch({ locks: manager.locks });
        const tabB = await reloadPage({ locks: manager.locks });
        await tabB.switchBranch('main');
        await tabB.deleteBranch(featureId);

        tabA.edit('detachedBeforeEmpty');
        await tabA.persistCrdtProject();
        expect(tabA.isDetachedFromDurableRoot()).toBe(true);

        await tabA.clearRecords();
        await expect(tabA.loadCrdtProject()).resolves.toBe(false);

        expect(tabA.isDetachedFromDurableRoot()).toBe(true);
        expect(tabA.heldRootLineage()).toBe(featureId);
    });

    it('keeps the committed owner lineage when shouldCommit flips false during storeLoadedRootList', async () => {
        await crashBetweenListAndRoot();
        const page = await openPage();
        let allowCommit = true;
        const originalCommit = page.branchStateAuthority.commit.bind(page.branchStateAuthority);
        const commitSpy = vi.spyOn(page.branchStateAuthority, 'commit').mockImplementation(async (input) => {
            commitSpy.mockRestore();
            allowCommit = false;
            return originalCommit(input);
        });

        await expect(page.loadCrdtProject({ shouldCommit: () => allowCommit })).resolves.toBe(false);

        const recoveredId = soleRecoveredBranch(page);
        expect(page.heldRootLineage()).toBe(recoveredId);
        page.edit('afterStoreRootOwnerWithdraw');
        await expect(page.persistCrdtProject()).resolves.toBeUndefined();

        await expect(page.storedLineage()).resolves.toBe(recoveredId);
        const reloaded = await reloadPage();
        expect(soleRecoveredBranch(reloaded)).toBe(recoveredId);
        expect(reloaded.edits()).toEqual({ shared: true, mainOnly: true, afterStoreRootOwnerWithdraw: true });
    });

    it('keeps a branch forked during a collaboration session when leaving the session (#9149)', async () => {
        const page = await openPage();
        page.createProject();
        page.edit('mainBase');
        await page.compactProject();

        const begun = await page.beginBranchSession();
        if (begun.status !== 'begun') {
            throw new Error(`Expected session to begin, got ${begun.reason}`);
        }

        const ideaId = await page.forkProjectBranch('Idea');
        page.edit('ideaEdit');
        await page.persistCrdtProject();

        await expect(page.endBranchSession(begun.handle)).resolves.toBe('restored');

        const state = page.branchState();
        const mainRecord = state.branches.find(({ branchId }) => branchId === 'main');
        const ideaRecord = state.branches.find(({ branchId }) => branchId === ideaId);
        expect(mainRecord?.name).toBe('Main');
        expect(mainRecord?.rootDocId).toBe('branch_main');
        expect(ideaRecord?.name).toBe('Idea');
        expect(ideaRecord?.rootDocId).toBe(`branch_${ideaId}`);
        expect(state.activeBranchId).toBe(ideaId);
        expect(page.heldRootLineage()).toBe(ideaId);

        await expect(page.switchAndRead('main')).resolves.toEqual({ mainBase: true });

        // Subsequent fork, delete, and reload keep every branch with zero recovered branches.
        const secondId = await page.forkProjectBranch('Second');
        page.edit('secondEdit');
        await page.persistCrdtProject();
        await page.deleteBranch(ideaId);
        await page.persistCrdtProject();

        const reloaded = await reloadPage();
        expect(reloaded.recoveredBranches()).toEqual([]);
        expect(reloaded.branchState().branches.map(({ branchId }) => branchId)).toEqual(['main', secondId]);
        expect(reloaded.edits()).toEqual({ mainBase: true, secondEdit: true });
        await expect(reloaded.switchAndRead('main')).resolves.toEqual({ mainBase: true });
    });

    it('keeps a branch switch made during a collaboration session across leave and reload (#9149)', async () => {
        const { page, featureId } = await saveEditOnForkedBranch();
        await page.switchBranch('main');
        page.edit('mainOnly');
        await page.persistCrdtProject();

        const begun = await page.beginBranchSession();
        if (begun.status !== 'begun') {
            throw new Error(`Expected session to begin, got ${begun.reason}`);
        }

        await expect(page.switchAndRead(featureId)).resolves.toEqual({ shared: true, featureFirst: true });
        await expect(page.endBranchSession(begun.handle)).resolves.toBe('restored');

        expect(page.branchState().activeBranchId).toBe(featureId);
        expect(page.heldRootLineage()).toBe(featureId);
        expect(page.edits()).toEqual({ shared: true, featureFirst: true });

        const reloaded = await reloadPage();
        expect(reloaded.recoveredBranches()).toEqual([]);
        expect(reloaded.branchState().activeBranchId).toBe(featureId);
        expect(reloaded.edits()).toEqual({ shared: true, featureFirst: true });
    });

    it('keeps a branch deletion made during a collaboration session across leave and reload (#9149)', async () => {
        const { page, featureId } = await saveEditOnForkedBranch();
        await page.switchBranch('main');
        page.edit('mainOnly');
        await page.persistCrdtProject();

        const begun = await page.beginBranchSession();
        if (begun.status !== 'begun') {
            throw new Error(`Expected session to begin, got ${begun.reason}`);
        }

        await page.deleteBranch(featureId);
        await expect(page.endBranchSession(begun.handle)).resolves.toBe('restored');

        expect(listedIds(page)).toEqual(['main']);
        const reloaded = await reloadPage();
        expect(reloaded.recoveredBranches()).toEqual([]);
        expect(listedIds(reloaded)).toEqual(['main']);
        expect(reloaded.edits()).toEqual({ shared: true, mainOnly: true });
    });
});
