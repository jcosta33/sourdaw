import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    blockEveryDurableRead,
    bootBranchStateInstance,
    branchList,
    forkedBranch,
    installBranchStateLockManager,
    removeBranchStateLockManager,
} from '../../repositories/__tests__/branchStateHarness';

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

describe('getBranchesLostOnReplacement', () => {
    beforeEach(() => {
        window.localStorage.clear();
        installBranchStateLockManager();
    });

    afterEach(() => {
        removeBranchStateLockManager();
    });

    it('lists every branch but the open one', async () => {
        const { store, getBranchesLostOnReplacement } = await bootWithUseCase();
        store.set({ ...branchList(idea), activeBranchId: 'idea' });

        expect(getBranchesLostOnReplacement()).toEqual({ lost: [{ branchId: 'main', name: 'Main' }] });
    });

    it("keeps the branch that was open before the session, not the session's, during and after it", async () => {
        const { authority, store, getBranchesLostOnReplacement } = await bootWithUseCase();
        await authority.commit({
            expectedRevision: authority.captureRevision(),
            next: { ...branchList(idea), activeBranchId: 'idea' },
        });
        const session = await authority.beginSession();
        if (session.status !== 'begun') {
            throw new Error(`session refused (${session.reason})`);
        }
        await authority.projectSession(session.handle, branchList());
        expect(store.value?.activeBranchId).toBe('main');

        expect(getBranchesLostOnReplacement().lost).toEqual([{ branchId: 'main', name: 'Main' }]);

        await authority.endSession(session.handle);
        expect(store.value?.activeBranchId).toBe('idea');
        expect(getBranchesLostOnReplacement().lost).toEqual([{ branchId: 'main', name: 'Main' }]);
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
