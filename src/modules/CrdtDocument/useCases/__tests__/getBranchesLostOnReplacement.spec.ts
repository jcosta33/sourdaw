import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';

import {
    blockEveryDurableRead,
    bootBranchStateInstance,
    branchList,
    forkedBranch,
    installBranchStateLockManager,
    loadBranchStateInstance,
    removeBranchStateLockManager,
} from '../../repositories/__tests__/branchStateHarness';

// Every module graph has to start with its own state, as every page load does.
vi.mock('#/utils/HMR/createHmrPersistentState', () => ({
    createHmrPersistentState: <State>(_key: string, factory: () => State): State => factory(),
}));
vi.mock('../projection/projectProjection', () => ({ projectCrdtToStores: vi.fn() }));

const idea = forkedBranch('idea', 'Idea');
const guest = forkedBranch('guest', 'Guest');

/** A booted instance and the use case resolved in the same module graph. */
async function bootWithUseCase() {
    const instance = await bootBranchStateInstance();
    const { getBranchesLostOnReplacement } = await import('../getBranchesLostOnReplacement');
    return { ...instance, getBranchesLostOnReplacement };
}

/** An instance whose own list holds Idea, now inside a session that shows the peer's Guest instead. */
async function bootInSession() {
    const instance = await bootWithUseCase();
    await instance.authority.commit({
        expectedRevision: instance.authority.captureRevision(),
        next: branchList(idea),
    });
    const session = await instance.authority.beginSession();
    if (session.status !== 'begun') {
        throw new Error(`session refused (${session.reason})`);
    }
    await instance.authority.projectSession(session.handle, branchList(guest));
    return instance;
}

/** A page with a saved project, where forks, switches and sessions run the real code. */
async function openProjectPage() {
    vi.resetModules();
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
    const { fillCrdtDocumentRegisteredPorts } = await import('../../__tests__/fillRegisteredPorts');
    const { automergeRepository } = await import('../../repositories/automergeRepository');
    const { branchStateAuthority } = await import('../../repositories/branchStateAuthority');
    const { branchStore } = await import('../../stores/branchStore');
    const { branchSwitchTransport } = await import('../crdtBranching/branchSwitchTransport');
    const { forkProjectBranch } = await import('../crdtBranching/forkProjectBranch');
    const { switchBranch } = await import('../crdtBranching/switchBranch');
    const { beginBranchSession } = await import('../beginBranchSession');
    const { endBranchSession } = await import('../endBranchSession');
    const { compactProject } = await import('../compactProject');
    const { loadCrdtProject } = await import('../loadCrdtProject');
    const { getBranchesLostOnReplacement } = await import('../getBranchesLostOnReplacement');

    fillCrdtDocumentRegisteredPorts();
    branchSwitchTransport.configure({
        isIdle: () => true,
        stop: () => Promise.resolve(),
        hasActiveRecording: () => false,
        stopRecording: () => Promise.resolve(),
    });
    branchStateAuthority.hydrateFromDurableState();
    await branchStateAuthority.settleBoot();
    automergeRepository.createProject('project');
    await compactProject();

    return {
        forkProjectBranch,
        switchBranch,
        loadCrdtProject,
        lostNames: (): string[] => getBranchesLostOnReplacement().lost.map(({ name }) => name),
        kept: () => getBranchesLostOnReplacement().kept,
        activeName(): string | undefined {
            const state = branchStore.value;
            return state?.branches.find(({ branchId }) => branchId === state.activeBranchId)?.name;
        },
        branchId(name: string): string {
            const branch = branchStore.value?.branches.find((candidate) => candidate.name === name);
            if (!branch) {
                throw new Error(`Expected a branch named ${name}`);
            }
            return branch.branchId;
        },
        /** Replace the visible list without moving the root, as a conflicting writer could. */
        showList(state: ReturnType<typeof branchList>): void {
            branchStore.set(state);
        },
        /** Join a session; the returned call leaves it, restoring the pre-session list. */
        async startSession(): Promise<() => Promise<unknown>> {
            const session = await beginBranchSession();
            if (session.status !== 'begun') {
                throw new Error(`session refused (${session.reason})`);
            }
            return () => endBranchSession(session.handle);
        },
    };
}

// The first import of each module graph is transform work, not case behavior.
beforeAll(async () => {
    await loadBranchStateInstance();
    await import('../getBranchesLostOnReplacement');
    await import('../../__tests__/fillRegisteredPorts');
    await import('../crdtBranching/forkProjectBranch');
    await import('../crdtBranching/switchBranch');
    await import('../beginBranchSession');
    await import('../endBranchSession');
    await import('../compactProject');
    await import('../loadCrdtProject');
}, 30_000);

describe('getBranchesLostOnReplacement', () => {
    beforeEach(() => {
        window.localStorage.clear();
        installBranchStateLockManager();
    });

    afterEach(() => {
        removeBranchStateLockManager();
    });

    it('leaves out temporary drum preview branches', async () => {
        const { store, getBranchesLostOnReplacement } = await bootWithUseCase();
        store.set(branchList(idea, { ...forkedBranch('preview', 'Groove A'), note: 'agent-preview:owner-1' }));

        expect(getBranchesLostOnReplacement().lost).toEqual([{ branchId: 'idea', name: 'Idea' }]);
    });

    it("lists the user's own pre-session branches beside the session's", async () => {
        const { getBranchesLostOnReplacement } = await bootInSession();

        expect(getBranchesLostOnReplacement().lost).toEqual([
            { branchId: 'guest', name: 'Guest' },
            { branchId: 'idea', name: 'Idea' },
        ]);
    });

    it('falls back to the visible list when storage cannot be read', async () => {
        const { getBranchesLostOnReplacement } = await bootInSession();

        const restore = blockEveryDurableRead();
        try {
            expect(getBranchesLostOnReplacement().lost).toEqual([{ branchId: 'guest', name: 'Guest' }]);
        } finally {
            restore();
        }
    });
});

describe('getBranchesLostOnReplacement with the root the project really holds', () => {
    beforeEach(() => {
        window.localStorage.clear();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('lists every branch but the open one', async () => {
        const page = await openProjectPage();
        expect(page.lostNames()).toEqual([]);

        await page.forkProjectBranch('Idea');

        expect(page.lostNames()).toEqual(['Main']);
    });

    it('answers Main as the kept branch while Main is open', async () => {
        const page = await openProjectPage();

        expect(page.kept()).toEqual({ branchId: 'main', name: 'Main' });
    });

    it('answers the held branch as kept after a fork', async () => {
        const page = await openProjectPage();

        await page.forkProjectBranch('Idea');

        expect(page.kept()).toEqual({ branchId: page.branchId('Idea'), name: 'Idea' });
    });

    it('answers the held branch as kept when a withdrawn load leaves it in place', async () => {
        const page = await openProjectPage();
        await page.forkProjectBranch('Idea');

        await page.loadCrdtProject({ shouldCommit: () => false });

        expect(page.kept()).toEqual({ branchId: page.branchId('Idea'), name: 'Idea' });
        expect(page.lostNames()).toEqual(['Main']);
    });

    it('answers no kept branch when the held branch is not in the list', async () => {
        const page = await openProjectPage();
        await page.forkProjectBranch('Idea');
        page.showList(branchList());

        expect(page.kept()).toBeNull();
        expect(page.lostNames()).toEqual(['Main']);
    });

    it('names Main for a branch forked inside a session, during it and after leaving', async () => {
        const page = await openProjectPage();
        const leaveSession = await page.startSession();
        await page.forkProjectBranch('Idea');

        expect(page.lostNames()).toEqual(['Main']);

        await leaveSession();
        expect(page.activeName()).toBe('Idea');
        expect(page.lostNames()).toEqual(['Main']);
    });

    it('names Main after switching to another branch inside a session, during it and after leaving', async () => {
        const page = await openProjectPage();
        await page.forkProjectBranch('Idea');
        await page.switchBranch(page.branchId('Main'));
        const leaveSession = await page.startSession();
        await page.switchBranch(page.branchId('Idea'));

        expect(page.lostNames()).toEqual(['Main']);

        await leaveSession();
        expect(page.activeName()).toBe('Idea');
        expect(page.lostNames()).toEqual(['Main']);
    });

    it('keeps the switched-to branch after leaving a session that switched to Main', async () => {
        const page = await openProjectPage();
        await page.forkProjectBranch('Idea');
        const leaveSession = await page.startSession();
        await page.switchBranch(page.branchId('Main'));

        expect(page.lostNames()).toEqual(['Idea']);

        await leaveSession();
        expect(page.activeName()).toBe('Main');
        expect(page.lostNames()).toEqual(['Idea']);
    });

    it('names Main after a withdrawn load keeps the held branch', async () => {
        const page = await openProjectPage();
        await page.forkProjectBranch('Idea');

        await expect(page.loadCrdtProject({ shouldCommit: () => false })).resolves.toBe(false);

        expect(page.activeName()).toBe('Idea');
        expect(page.lostNames()).toEqual(['Main']);
    });
});
