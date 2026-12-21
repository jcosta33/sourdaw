import { load } from '@automerge/automerge';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';

// Every module graph has to start with its own state, as every page load does.
vi.mock('#/utils/HMR/createHmrPersistentState', () => ({
    createHmrPersistentState: <State>(_key: string, factory: () => State): State => factory(),
}));
vi.mock('../projection/projectProjection', () => ({ projectCrdtToStores: vi.fn() }));

type Edits = Record<string, boolean>;
type ProjectRoot = { edits: Edits };

/** A fresh module graph over the same IndexedDB and localStorage. */
async function openPage() {
    vi.resetModules();
    vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
    const { fillCrdtDocumentRegisteredPorts } = await import('../../__tests__/fillRegisteredPorts');
    const { openDatabase, STORE_NAME } = await import('../../repositories/crdtPersistence/helpers');
    const { loadPersistenceSnapshotFromIdb } =
        await import('../../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb');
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
        edits: (): Edits => docEdits('root'),
        handle: (docId: string) => automergeRepository.getDoc(docId),
        async switchAndRead(branchId: string): Promise<Edits> {
            await switchBranch(branchId);
            return docEdits('root');
        },
        recoveredBranches() {
            return branchState().branches.filter(({ name }) => name === 'Recovered branch');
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
            const database = await openDatabase();
            if (!database) {
                throw new Error('Expected IndexedDB');
            }
            await new Promise<void>((resolve, reject) => {
                const transaction = database.transaction(STORE_NAME, 'readwrite');
                transaction.objectStore(STORE_NAME).delete(PERSISTENCE_AUTHORITY_KEY);
                transaction.oncomplete = () => resolve();
                transaction.onerror = () => reject(transaction.error ?? new Error('IDB delete failed'));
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

async function reloadPage() {
    const page = await openPage();
    await expect(page.loadCrdtProject()).resolves.toBe(true);
    return page;
}

/** A durable project on a forked branch holding one edit made since the fork. */
async function saveEditOnForkedBranch() {
    const page = await openPage();
    page.createProject();
    page.edit('shared');
    await page.compactProject();
    const featureId = await page.forkProjectBranch('feature');
    page.edit('featureFirst');
    await page.persistCrdtProject();
    return { page, featureId };
}

type Page = Awaited<ReturnType<typeof openPage>>;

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

/** Main's root, with neither Main's nor the listed active fork's snapshot inside its history. */
async function divergeEveryCandidateFromTheRoot() {
    const { page, featureId } = await saveEditOnForkedBranch();
    await page.switchBranch('main');
    page.edit('rootOnly');
    page.edit('mainSnapshotOnly', 'branch_main');
    await page.compactProject();
    await page.commitBranchList({ ...page.branchState(), activeBranchId: featureId });
    return { featureId };
}

function expectOneRecoveredBranch(page: Page, branchId: string): void {
    expect(page.recoveredBranches().map((branch) => branch.branchId)).toEqual([branchId]);
    expect(page.branchState().activeBranchId).toBe(branchId);
}

describe('branch edits across a reload', () => {
    beforeEach(() => {
        window.localStorage.clear();
        vi.stubGlobal('indexedDB', new IDBFactory());
    });

    afterEach(() => {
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

    it("keeps Main's root when the list names a fork whose switch never reached storage", async () => {
        const { page, featureId } = await saveEditOnForkedBranch();
        await page.switchBranch('main');
        page.edit('mainOnly');
        await page.persistCrdtProject();
        // What a crash leaves between a switch's branch commit and its document save.
        await page.commitBranchList({ ...page.branchState(), activeBranchId: featureId });

        const reloaded = await reloadPage();

        expect(reloaded.edits()).toEqual({ shared: true, mainOnly: true });
        expect(reloaded.branchState().activeBranchId).toBe('main');
        reloaded.edit('mainAfter');
        await reloaded.persistCrdtProject();
        await expect(reloaded.switchAndRead(featureId)).resolves.toEqual({ shared: true, featureFirst: true });
        const again = await reloadPage();
        await expect(again.switchAndRead('main')).resolves.toEqual({ shared: true, mainOnly: true, mainAfter: true });
    });

    it("keeps the fork's root when the list names Main and that switch never reached storage", async () => {
        const { page, featureId } = await saveEditOnForkedBranch();
        await page.commitBranchList({ ...page.branchState(), activeBranchId: 'main' });

        const reloaded = await reloadPage();

        expect(reloaded.edits()).toEqual({ shared: true, featureFirst: true });
        expect(reloaded.branchState().activeBranchId).toBe(featureId);
        await expect(reloaded.switchAndRead('main')).resolves.toEqual({ shared: true });
        await expect(reloaded.switchAndRead(featureId)).resolves.toEqual({ shared: true, featureFirst: true });
    });

    it('recovers an unlisted root branch beside a reachable Main', async () => {
        const { recoveredId } = await loseTheRootBranchFromTheList();

        const reloaded = await reloadPage();

        expectOneRecoveredBranch(reloaded, recoveredId);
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
        expectOneRecoveredBranch(second, recoveredId);
        const third = await reloadPage();

        expectOneRecoveredBranch(third, recoveredId);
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

        expectOneRecoveredBranch(again, recoveredId);
        expect(again.edits()).toEqual({ shared: true, featureFirst: true, recoveredOnly: true });
        await expect(again.switchAndRead('main')).resolves.toEqual({ shared: true, mainOnly: true });
    });

    it('keeps the listed fork active when no lineage was ever stored', async () => {
        const { page, featureId } = await saveEditOnForkedBranch();
        await page.compactProject();
        await page.deleteStoredAuthority();

        const reloaded = await reloadPage();

        expect(reloaded.branchState().activeBranchId).toBe(featureId);
        expect(reloaded.edits()).toEqual({ shared: true, featureFirst: true });
        await expect(reloaded.compactAndReadDisk()).resolves.toMatchObject({ lineage: featureId });
        await expect(reloaded.switchAndRead('main')).resolves.toEqual({ shared: true });
    });

    it('rejects a stored Main lineage whose branch holds an edit the root lacks', async () => {
        const { page, featureId } = await saveEditOnForkedBranch();
        page.edit('mainSnapshotOnly', 'branch_main');
        await page.compactProject();
        await page.storeRootLineage('main');

        const reloaded = await reloadPage();

        expect(reloaded.branchState().activeBranchId).toBe(featureId);
        expect(reloaded.edits()).toEqual({ shared: true, featureFirst: true });
        await expect(reloaded.compactAndReadDisk()).resolves.toMatchObject({ lineage: featureId });
        await expect(reloaded.switchAndRead('main')).resolves.toEqual({ shared: true, mainSnapshotOnly: true });
    });

    it('loses no edit and keeps the fork snapshot reachable when an unchanged Main ties with the fork', async () => {
        const { page, featureId } = await saveEditOnForkedBranch();
        await page.compactProject();
        await page.storeRootLineage('main');

        const reloaded = await reloadPage();

        expect(reloaded.edits()).toEqual({ shared: true, featureFirst: true });
        await expect(reloaded.switchAndRead(featureId)).resolves.toEqual({ shared: true });
        await expect(reloaded.switchAndRead('main')).resolves.toEqual({ shared: true, featureFirst: true });
    });

    it('keeps all three contents reachable when no candidate snapshot is inside the root', async () => {
        const { featureId } = await divergeEveryCandidateFromTheRoot();

        const reloaded = await reloadPage();

        const [recovered] = reloaded.recoveredBranches();
        if (!recovered) {
            throw new Error('Expected a recovered branch');
        }
        expectOneRecoveredBranch(reloaded, recovered.branchId);
        const rootContent = { shared: true, rootOnly: true };
        expect(reloaded.edits()).toEqual(rootContent);
        await expect(reloaded.compactAndReadDisk()).resolves.toEqual({
            lineage: recovered.branchId,
            edits: rootContent,
        });
        const again = await reloadPage();
        expectOneRecoveredBranch(again, recovered.branchId);
        expect(again.edits()).toEqual(rootContent);
        await expect(again.switchAndRead('main')).resolves.toEqual({ shared: true, mainSnapshotOnly: true });
        await expect(again.switchAndRead(featureId)).resolves.toEqual({ shared: true, featureFirst: true });
        await expect(again.switchAndRead(recovered.branchId)).resolves.toEqual(rootContent);
    });
});
