import { describe, expect, it } from 'vitest';

import { createControlledLockManager } from '../createControlledLockManager';

async function settledWithin(promise: Promise<void>): Promise<boolean> {
    let settled = false;
    void promise.then(() => {
        settled = true;
        return settled;
    });
    // A granted request settles through a few promise hops; a macrotask lets all of them run.
    await new Promise((resolve) => setImmediate(resolve));
    return settled;
}

async function requestAndRelease(manager: ReturnType<typeof createControlledLockManager>, name: string) {
    await manager.locks.request(name, () => undefined);
}

describe('createControlledLockManager nextRequest', () => {
    it('keeps a named wait pending for requests under other names and resolves it on its own name', async () => {
        const manager = createControlledLockManager();
        const wait = manager.nextRequest('wanted');

        await requestAndRelease(manager, 'other');
        expect(await settledWithin(wait)).toBe(false);

        await requestAndRelease(manager, 'wanted');
        expect(await settledWithin(wait)).toBe(true);
    });

    it('resolves an unnamed wait on a request under any name', async () => {
        const manager = createControlledLockManager();
        const wait = manager.nextRequest();

        await requestAndRelease(manager, 'anything');

        expect(await settledWithin(wait)).toBe(true);
    });

    it('does not resolve a wait for a request made before the wait was created', async () => {
        const manager = createControlledLockManager();
        await requestAndRelease(manager, 'wanted');

        const wait = manager.nextRequest('wanted');

        expect(await settledWithin(wait)).toBe(false);
    });

    it('resolves every wait that matches one request and leaves the others pending', async () => {
        const manager = createControlledLockManager();
        const named = manager.nextRequest('wanted');
        const unnamed = manager.nextRequest();
        const other = manager.nextRequest('other');

        await requestAndRelease(manager, 'wanted');

        expect([await settledWithin(named), await settledWithin(unnamed), await settledWithin(other)]).toEqual([
            true,
            true,
            false,
        ]);
    });
});

describe('createControlledLockManager shared and exclusive modes', () => {
    it('allows multiple shared holders concurrently', async () => {
        const manager = createControlledLockManager();
        const releaseFirst = Promise.withResolvers<void>();
        const releaseSecond = Promise.withResolvers<void>();
        const events: string[] = [];

        const first = manager.locks.request('branch', { mode: 'shared' }, async (lock) => {
            events.push(`first:${lock?.mode ?? 'none'}`);
            await releaseFirst.promise;
        });
        const second = manager.locks.request('branch', { mode: 'shared' }, async (lock) => {
            events.push(`second:${lock?.mode ?? 'none'}`);
            await releaseSecond.promise;
        });

        await new Promise((resolve) => setImmediate(resolve));
        expect(events).toEqual(['first:shared', 'second:shared']);

        releaseFirst.resolve();
        releaseSecond.resolve();
        await Promise.all([first, second]);
    });

    it('queues an exclusive holder behind active shared holders and blocks later shared requests (FIFO)', async () => {
        const manager = createControlledLockManager();
        const releaseShared1 = Promise.withResolvers<void>();
        const releaseExclusive = Promise.withResolvers<void>();
        const events: string[] = [];

        const shared1 = manager.locks.request('branch', { mode: 'shared' }, async () => {
            events.push('shared1:enter');
            await releaseShared1.promise;
            events.push('shared1:exit');
        });
        const exclusive = manager.locks.request('branch', { mode: 'exclusive' }, async () => {
            events.push('exclusive:enter');
            await releaseExclusive.promise;
            events.push('exclusive:exit');
        });
        const shared2 = manager.locks.request('branch', { mode: 'shared' }, () => {
            events.push('shared2:enter');
        });

        await new Promise((resolve) => setImmediate(resolve));
        expect(events).toEqual(['shared1:enter']);

        releaseShared1.resolve();
        await new Promise((resolve) => setImmediate(resolve));
        expect(events).toEqual(['shared1:enter', 'shared1:exit', 'exclusive:enter']);

        releaseExclusive.resolve();
        await Promise.all([shared1, exclusive, shared2]);
        expect(events).toEqual(['shared1:enter', 'shared1:exit', 'exclusive:enter', 'exclusive:exit', 'shared2:enter']);
    });

    it('respects ifAvailable for shared and exclusive modes against active holders and queued writers', async () => {
        const manager = createControlledLockManager();
        const releaseShared = Promise.withResolvers<void>();
        const releaseExclusive = Promise.withResolvers<void>();

        const activeShared = manager.locks.request('branch', { mode: 'shared' }, async () => {
            await releaseShared.promise;
        });
        await new Promise((resolve) => setImmediate(resolve));

        let sharedIfAvailable: Lock | null = null;
        await manager.locks.request('branch', { mode: 'shared', ifAvailable: true }, (lock) => {
            sharedIfAvailable = lock;
        });
        expect(sharedIfAvailable).toEqual({ name: 'branch', mode: 'shared' });

        let exclusiveIfAvailable: Lock | null = { name: 'sentinel', mode: 'exclusive' };
        await manager.locks.request('branch', { mode: 'exclusive', ifAvailable: true }, (lock) => {
            exclusiveIfAvailable = lock;
        });
        expect(exclusiveIfAvailable).toBeNull();

        const queuedExclusive = manager.locks.request('branch', { mode: 'exclusive' }, async () => {
            await releaseExclusive.promise;
        });
        let sharedBehindWriter: Lock | null = { name: 'sentinel', mode: 'shared' };
        await manager.locks.request('branch', { mode: 'shared', ifAvailable: true }, (lock) => {
            sharedBehindWriter = lock;
        });
        expect(sharedBehindWriter).toBeNull();

        releaseShared.resolve();
        releaseExclusive.resolve();
        await Promise.all([activeShared, queuedExclusive]);
    });

    it('rejects cleanly when a queued or ifAvailable callback throws synchronously', async () => {
        const manager = createControlledLockManager();
        const queuedError = new Error('queued sync boom');
        const probeError = new Error('ifAvailable sync boom');

        await expect(
            manager.locks.request('branch', { mode: 'exclusive' }, () => {
                throw queuedError;
            })
        ).rejects.toBe(queuedError);

        // Lock was released after the synchronous throw.
        const releaseHeld = Promise.withResolvers<void>();
        const held = manager.locks.request('branch', { mode: 'exclusive' }, async () => {
            await releaseHeld.promise;
        });
        await new Promise((resolve) => setImmediate(resolve));

        await expect(
            manager.locks.request('branch', { mode: 'exclusive', ifAvailable: true }, (lock) => {
                expect(lock).toBeNull();
                throw probeError;
            })
        ).rejects.toBe(probeError);

        releaseHeld.resolve();
        await held;
    });
});
