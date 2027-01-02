import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installFakeIndexedDb } from '../../../__tests__/fakeIndexedDb';

const KEY = 'sourdaw:project:1700000000000';
const JSON_BODY = JSON.stringify({ version: 1, meta: { name: 'Small', updatedAt: 5 } });

describe('writeNamedProjectJsonByKey', () => {
    beforeEach(() => {
        localStorage.clear();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.resetModules();
    });

    // AC-1. Mutation: restoring `window.localStorage.setItem(key, json)` in
    // writeNamedProjectJsonByKey reds `expect(localStorage.length).toBe(0)`.
    it('writes no project content to localStorage', async () => {
        const controls = installFakeIndexedDb();
        const { writeNamedProjectJsonByKey } = await import('../writeNamedProjectJsonByKey');

        await writeNamedProjectJsonByKey(KEY, JSON_BODY);

        expect(localStorage.getItem(KEY)).toBeNull();
        expect(localStorage.length).toBe(0);
        expect(controls.values.get(KEY)).toBe(JSON_BODY);
    });

    // AC-2. Mutation: resolving on `request.onsuccess` instead of
    // `transaction.oncomplete` reds `rejects.toThrow(/abort/i)` — the fake fires
    // request success before the abort verdict, exactly as IndexedDB does.
    it('rejects when the transaction aborts after its request reported success', async () => {
        const controls = installFakeIndexedDb();
        controls.abortWrites();
        const { writeNamedProjectJsonByKey } = await import('../writeNamedProjectJsonByKey');

        await expect(writeNamedProjectJsonByKey(KEY, JSON_BODY)).rejects.toThrow(/abort/i);
        expect(controls.values.has(KEY)).toBe(false);
    });

    // AC-2. Mutation: restoring `if (!db) { return; }` in storageSupport's put
    // reds `expect(controls.values.get(KEY)).toBe(JSON_BODY)` — the write is
    // issued while the open is still pending and must be queued, not dropped.
    it('lands a write issued before the database open resolves', async () => {
        const controls = installFakeIndexedDb({ deferOpen: true });
        const { writeNamedProjectJsonByKey } = await import('../writeNamedProjectJsonByKey');

        const write = writeNamedProjectJsonByKey(KEY, JSON_BODY);
        controls.completeOpen();
        await write;

        expect(controls.values.get(KEY)).toBe(JSON_BODY);
    });

    // F5. A connection can die after a successful open — another tab's
    // `versionchange`, a UA-forced close, eviction. Before this change that made
    // writes silent no-ops; caching the dead handle instead makes every
    // subsequent save reject permanently until reload, which is a worse
    // failure. The cached connection must be dropped and reopened.
    // Mutation: removing the `onversionchange`/`onclose` invalidation from
    // storageSupport reds `await write` with InvalidStateError.
    it('reopens after the cached connection is closed underneath it', async () => {
        const controls = installFakeIndexedDb();
        const { writeNamedProjectJsonByKey } = await import('../writeNamedProjectJsonByKey');
        await writeNamedProjectJsonByKey(KEY, JSON_BODY);

        controls.closeConnection();

        const second = JSON.stringify({ version: 1, meta: { name: 'After', updatedAt: 6 } });
        await writeNamedProjectJsonByKey(KEY, second);

        expect(controls.values.get(KEY)).toBe(second);
    });

    // AC-2. A write that can never be observed must be reported as a failure,
    // not swallowed. Mutation: resolving instead of rejecting when the database
    // is unavailable reds `rejects.toThrow(/unavailable/i)`.
    it('rejects when the database cannot be opened', async () => {
        const controls = installFakeIndexedDb({ deferOpen: true });
        const { writeNamedProjectJsonByKey } = await import('../writeNamedProjectJsonByKey');

        const write = writeNamedProjectJsonByKey(KEY, JSON_BODY);
        controls.failOpen();

        await expect(write).rejects.toThrow(/unavailable/i);
    });

    it('atomically writes JSON and companion branch bundle in one transaction and reads it back', async () => {
        const controls = installFakeIndexedDb();
        const { writeNamedProjectJsonByKey } = await import('../writeNamedProjectJsonByKey');
        const { readRecentProjectBranches } = await import('../readRecentProjectBranches');
        const { getRecentProjectBranchesKey, RECENT_PROJECT_BRANCHES_FORMAT_VERSION } = await import(
            '../../../models/RecentProjectBranches'
        );

        const bundle = {
            formatVersion: RECENT_PROJECT_BRANCHES_FORMAT_VERSION,
            projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
            updatedAt: 5,
            sdaw: new Uint8Array([10, 20, 30]),
            branchState: { activeBranchId: 'main', branches: [] },
        };

        const txBefore = controls.writeTransactionCount();
        await writeNamedProjectJsonByKey(KEY, JSON_BODY, bundle);

        expect(controls.writeTransactionCount() - txBefore).toBe(1);
        expect(controls.values.get(KEY)).toBe(JSON_BODY);
        expect(controls.values.get(getRecentProjectBranchesKey(KEY))).toEqual(bundle);
        await expect(readRecentProjectBranches(KEY)).resolves.toEqual({ status: 'ok', record: bundle });
    });

    it('atomically writes JSON and deletes a stale companion branch bundle when branchBundle is null', async () => {
        const controls = installFakeIndexedDb();
        const { writeNamedProjectJsonByKey } = await import('../writeNamedProjectJsonByKey');
        const { readRecentProjectBranches } = await import('../readRecentProjectBranches');
        const { getRecentProjectBranchesKey, RECENT_PROJECT_BRANCHES_FORMAT_VERSION } = await import(
            '../../../models/RecentProjectBranches'
        );

        const bundle = {
            formatVersion: RECENT_PROJECT_BRANCHES_FORMAT_VERSION,
            projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
            updatedAt: 5,
            sdaw: new Uint8Array([10, 20, 30]),
            branchState: { activeBranchId: 'main', branches: [] },
        };
        await writeNamedProjectJsonByKey(KEY, JSON_BODY, bundle);

        const updatedJson = JSON.stringify({ version: 1, meta: { name: 'Single', updatedAt: 6 } });
        const txBefore = controls.writeTransactionCount();
        await writeNamedProjectJsonByKey(KEY, updatedJson, null);

        expect(controls.writeTransactionCount() - txBefore).toBe(1);
        expect(controls.values.get(KEY)).toBe(updatedJson);
        expect(controls.values.has(getRecentProjectBranchesKey(KEY))).toBe(false);
        await expect(readRecentProjectBranches(KEY)).resolves.toEqual({ status: 'none' });
    });

    it('rejects oversized companion branch bundles without writing either key', async () => {
        const controls = installFakeIndexedDb();
        const { writeNamedProjectJsonByKey } = await import('../writeNamedProjectJsonByKey');
        const {
            getRecentProjectBranchesKey,
            MAX_RECENT_PROJECT_BRANCHES_BYTES,
            RECENT_PROJECT_BRANCHES_FORMAT_VERSION,
        } = await import('../../../models/RecentProjectBranches');

        const oversized = {
            formatVersion: RECENT_PROJECT_BRANCHES_FORMAT_VERSION,
            projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
            updatedAt: 5,
            sdaw: new Uint8Array(MAX_RECENT_PROJECT_BRANCHES_BYTES + 1),
            branchState: { activeBranchId: 'main', branches: [] },
        };

        await expect(writeNamedProjectJsonByKey(KEY, JSON_BODY, oversized)).rejects.toThrow(/oversized/i);
        expect(controls.values.has(KEY)).toBe(false);
        expect(controls.values.has(getRecentProjectBranchesKey(KEY))).toBe(false);
    });

    it('rejects readRecentProjectBranches when IndexedDB is unavailable', async () => {
        const controls = installFakeIndexedDb({ deferOpen: true });
        const { readRecentProjectBranches } = await import('../readRecentProjectBranches');

        const reading = readRecentProjectBranches(KEY);
        controls.failOpen();

        await expect(reading).rejects.toThrow(/unavailable/i);
    });

    it('atomically deletes both the named JSON and companion branch bundle on removeNamedProjectJsonByKey', async () => {
        const controls = installFakeIndexedDb();
        const { writeNamedProjectJsonByKey } = await import('../writeNamedProjectJsonByKey');
        const { removeNamedProjectJsonByKey } = await import('../removeNamedProjectJsonByKey');
        const { getRecentProjectBranchesKey, RECENT_PROJECT_BRANCHES_FORMAT_VERSION } = await import(
            '../../../models/RecentProjectBranches'
        );

        await writeNamedProjectJsonByKey(KEY, JSON_BODY, {
            formatVersion: RECENT_PROJECT_BRANCHES_FORMAT_VERSION,
            projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
            updatedAt: 5,
            sdaw: new Uint8Array([1, 2]),
            branchState: { activeBranchId: 'main', branches: [] },
        });

        const txBefore = controls.writeTransactionCount();
        await removeNamedProjectJsonByKey(KEY);

        expect(controls.writeTransactionCount() - txBefore).toBe(1);
        expect(controls.values.has(KEY)).toBe(false);
        expect(controls.values.has(getRecentProjectBranchesKey(KEY))).toBe(false);
    });
});
