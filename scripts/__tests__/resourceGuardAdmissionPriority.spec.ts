import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it, vi } from 'vitest';

import { enterResourceSession } from '../resourceGuard.ts';

import type { ProcessTreeHost } from '../resourceGuardProcessTree.ts';

const MIB = 1024 ** 2;

it('protects an aged large waiter from later fitting requests', async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'rg-priority-'));
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout'] });
    let incumbent: Awaited<ReturnType<typeof enterResourceSession>> | undefined;
    let aged: Awaited<ReturnType<typeof enterResourceSession>> | undefined;
    let late: Awaited<ReturnType<typeof enterResourceSession>> | undefined;
    let young: Awaited<ReturnType<typeof enterResourceSession>> | undefined;
    let agedPromise: ReturnType<typeof enterResourceSession> | undefined;
    let latePromise: ReturnType<typeof enterResourceSession> | undefined;
    const order: string[] = [];
    try {
        let available = 14_254 * MIB;
        const common = {
            root,
            memorySampler: () => available,
            memoryReserveBytes: 2_048 * MIB,
            activeRssSampler: () => 0,
            waitIntervalMs: 60_000,
        };
        incumbent = await enterResourceSession({ ...common, command: 'incumbent', requiredRssBytes: 11_028 * MIB });
        let agedWaiting = false;
        agedPromise = enterResourceSession({
            ...common,
            command: 'aged',
            requiredRssBytes: 7_168 * MIB,
            onWait: () => {
                agedWaiting = true;
            },
        }).then((session) => {
            aged = session;
            order.push('aged');
            return session;
        });
        expect(agedWaiting).toBe(true);
        expect(aged).toBeUndefined();

        young = await enterResourceSession({ ...common, command: 'young', requiredRssBytes: 512 * MIB });
        expect(young.owned).toBe(true);
        young.release();
        young = undefined;

        await vi.advanceTimersByTimeAsync(600_000);
        expect(aged).toBeUndefined();
        available = 22_000 * MIB;
        const compatible = await enterResourceSession({
            ...common,
            command: 'compatible',
            requiredRssBytes: 512 * MIB,
        });
        expect(compatible.owned).toBe(true);
        compatible.release();
        available = 14_254 * MIB;
        latePromise = enterResourceSession({ ...common, command: 'late', requiredRssBytes: 512 * MIB }).then(
            (session) => {
                late = session;
                order.push('late');
                return session;
            }
        );
        await Promise.resolve();
        expect(late).toBeUndefined();

        incumbent.release();
        incumbent = undefined;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(aged?.owned).toBe(true);
        expect(order[0]).toBe('aged');
        expect(late?.owned).toBe(true);
    } finally {
        incumbent?.release();
        young?.release();
        aged?.release();
        late?.release();
        await vi.advanceTimersByTimeAsync(180_000);
        (await agedPromise)?.release();
        (await latePromise)?.release();
        vi.useRealTimers();
        rmSync(root, { recursive: true, force: true });
    }
});

it('lets ordinary work pass after expiry and hands priority to another aged waiter', async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'rg-expiry-'));
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout'] });
    let incumbent: Awaited<ReturnType<typeof enterResourceSession>> | undefined;
    const admitted: Array<Awaited<ReturnType<typeof enterResourceSession>>> = [];
    const pending: Array<ReturnType<typeof enterResourceSession>> = [];
    const order: string[] = [];
    try {
        const common = {
            root,
            availableMemoryBytes: 14_254 * MIB,
            memoryReserveBytes: 2_048 * MIB,
            activeRssSampler: () => 0,
            waitIntervalMs: 30_000,
        };
        incumbent = await enterResourceSession({ ...common, requiredRssBytes: 11_028 * MIB });
        for (const command of ['first', 'second']) {
            pending.push(
                enterResourceSession({ ...common, command, requiredRssBytes: 7_168 * MIB }).then((session) => {
                    admitted.push(session);
                    order.push(command);
                    return session;
                })
            );
        }
        await vi.advanceTimersByTimeAsync(720_000);
        const ordinary = await enterResourceSession({ ...common, command: 'ordinary', requiredRssBytes: 512 * MIB });
        expect(ordinary.owned).toBe(true);
        ordinary.release();
        await vi.advanceTimersByTimeAsync(30_000);
        let later: Awaited<ReturnType<typeof enterResourceSession>> | undefined;
        pending.push(
            enterResourceSession({ ...common, command: 'later', requiredRssBytes: 512 * MIB }).then((session) => {
                admitted.push(session);
                later = session;
                return session;
            })
        );
        await Promise.resolve();
        expect(later).toBeUndefined();
        incumbent.release();
        incumbent = undefined;
        await vi.advanceTimersByTimeAsync(30_000);
        expect(order[0]).toBe('second');
    } finally {
        incumbent?.release();
        for (const session of admitted) {
            session.release();
        }
        await vi.advanceTimersByTimeAsync(30_000);
        for (const session of admitted) {
            session.release();
        }
        await vi.advanceTimersByTimeAsync(30_000);
        for (const session of admitted) {
            session.release();
        }
        await Promise.all(pending);
        vi.useRealTimers();
        rmSync(root, { recursive: true, force: true });
    }
});

it('does not extend priority when memory dips or confirmation fails', async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'rg-dip-'));
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout'] });
    let incumbent: Awaited<ReturnType<typeof enterResourceSession>> | undefined;
    let aged: Awaited<ReturnType<typeof enterResourceSession>> | undefined;
    let agedPromise: ReturnType<typeof enterResourceSession> | undefined;
    let confirm = false;
    let later: Awaited<ReturnType<typeof enterResourceSession>> | undefined;
    let laterPromise: ReturnType<typeof enterResourceSession> | undefined;
    try {
        let available = 14_254 * MIB;
        const common = {
            root,
            memorySampler: () => available,
            memoryReserveBytes: 2_048 * MIB,
            activeRssSampler: () => 0,
            waitIntervalMs: 30_000,
        };
        incumbent = await enterResourceSession({ ...common, requiredRssBytes: 11_028 * MIB });
        agedPromise = enterResourceSession({
            ...common,
            requiredRssBytes: 7_168 * MIB,
            confirmAdmission: () => confirm,
        }).then((session) => {
            aged = session;
            return session;
        });
        await vi.advanceTimersByTimeAsync(600_000);
        incumbent.release();
        incumbent = undefined;
        available = 9_000 * MIB;
        const duringDip = await enterResourceSession({ ...common, requiredRssBytes: 512 * MIB });
        expect(duringDip.owned).toBe(true);
        duringDip.release();
        available = 9_500 * MIB;
        await vi.advanceTimersByTimeAsync(30_000);
        expect(aged).toBeUndefined();
        laterPromise = enterResourceSession({ ...common, requiredRssBytes: 512 * MIB }).then((session) => {
            later = session;
            return session;
        });
        await Promise.resolve();
        expect(later).toBeUndefined();
        await vi.advanceTimersByTimeAsync(90_000);
        expect(later?.owned).toBe(true);
        later?.release();
    } finally {
        incumbent?.release();
        confirm = true;
        aged?.release();
        await vi.advanceTimersByTimeAsync(60_000);
        (await agedPromise)?.release();
        (await laterPromise)?.release();
        vi.useRealTimers();
        rmSync(root, { recursive: true, force: true });
    }
});

it('does not let invalid, impossible, reused, dead or unverified priority block admission', async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'rg-invalid-'));
    const reservations = join(root, 'sourdaw-validation.reservations');
    mkdirSync(reservations);
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout'] });
    const host: ProcessTreeHost = {
        platform: () => 'darwin',
        processTable: () => [],
        processStartedAt: () => undefined,
        kill: () => true,
        terminateWindowsTree: () => undefined,
    };
    const record = {
        token: 'other',
        pid: process.pid,
        processStartedAt: 'expected start',
        reservedRssBytes: 512 * MIB,
        reserveBytes: 2_048 * MIB,
        issuedAt: Date.now(),
    };
    const dead: ProcessTreeHost = {
        ...host,
        kill: () => {
            const error = new Error('absent') as NodeJS.ErrnoException;
            error.code = 'ESRCH';
            throw error;
        },
    };
    const cases = [
        { content: '{', host },
        {
            content: JSON.stringify({ ...record, reservedRssBytes: 20_000 * MIB }),
            host: { ...host, processStartedAt: () => 'expected start' },
        },
        { content: JSON.stringify(record), host },
        { content: JSON.stringify(record), host: { ...host, processStartedAt: () => 'different start' } },
        { content: JSON.stringify(record), host: dead },
    ];
    try {
        for (const testCase of cases) {
            writeFileSync(join(reservations, 'admission-priority'), testCase.content);
            let available = 3_000 * MIB;
            let admitted: Awaited<ReturnType<typeof enterResourceSession>> | undefined;
            const pending = enterResourceSession({
                root,
                processHost: testCase.host,
                memorySampler: () => available,
                memoryReserveBytes: 2_048 * MIB,
                requiredRssBytes: 512 * MIB,
                activeRssSampler: () => 0,
                waitIntervalMs: 30_000,
            }).then((session) => {
                admitted = session;
                return session;
            });
            try {
                await Promise.resolve();
                expect(admitted?.owned).toBe(true);
            } finally {
                available = 30_000 * MIB;
                await vi.advanceTimersByTimeAsync(30_000);
                (await pending).release();
            }
        }
    } finally {
        vi.useRealTimers();
        rmSync(root, { recursive: true, force: true });
    }
});
