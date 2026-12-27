import { describe, it, expect, beforeEach, vi } from 'vitest';

describe('undoRecordingSettlementPort', () => {
    beforeEach(() => {
        vi.resetModules();
    });

    it('throws when no waiter is registered', async () => {
        const portModule = await import('../undoRecordingSettlementPort');
        expect(() => portModule.undoRecordingSettlementPort.read('testCaller')).toThrow(
            /testCaller: no recording settlement waiter is registered; call registerKernelPorts\(\) from #\/app\/registerKernelPorts/
        );
        await expect(portModule.undoRecordingSettlementPort.waitUntilSettled()).rejects.toThrow(
            /undoRecordingSettlementPort\.waitUntilSettled: no recording settlement waiter is registered; call registerKernelPorts\(\) from #\/app\/registerKernelPorts/
        );
        expect(() => portModule.undoRecordingSettlementPort.waitIfSettling()).toThrow(
            /undoRecordingSettlementPort\.waitIfSettling: no recording settlement waiter is registered; call registerKernelPorts\(\) from #\/app\/registerKernelPorts/
        );
    });

    it('returns undefined synchronously from waitIfSettling when the provider returns undefined', async () => {
        const portModule = await import('../undoRecordingSettlementPort');
        const provider = vi.fn(() => undefined);

        portModule.undoRecordingSettlementPort.setProvider(provider);

        expect(portModule.undoRecordingSettlementPort.waitIfSettling()).toBeUndefined();
        expect(provider).toHaveBeenCalledTimes(1);
    });

    it('returns and resolves the promise from waitIfSettling when the provider returns a promise', async () => {
        const portModule = await import('../undoRecordingSettlementPort');
        const { promise, resolve } = Promise.withResolvers<void>();
        const provider = vi.fn(() => promise);

        portModule.undoRecordingSettlementPort.setProvider(provider);

        const returned = portModule.undoRecordingSettlementPort.waitIfSettling();
        expect(returned).toBe(promise);
        expect(provider).toHaveBeenCalledTimes(1);

        let settled = false;
        const awaited = returned!.then(() => {
            settled = true;
            return true;
        });
        expect(settled).toBe(false);
        resolve();
        await expect(awaited).resolves.toBe(true);
        expect(settled).toBe(true);
    });

    it('waits for the registered provider and replaces it', async () => {
        const portModule = await import('../undoRecordingSettlementPort');
        const { promise: p1, resolve: r1 } = Promise.withResolvers<void>();
        let settled1 = false;
        const provider1 = vi.fn(() => p1);

        portModule.undoRecordingSettlementPort.setProvider(provider1);
        expect(portModule.undoRecordingSettlementPort.read('spec')).toBe(provider1);

        const waitPromise1 = portModule.undoRecordingSettlementPort.waitUntilSettled().then(() => {
            settled1 = true;
            return true;
        });
        expect(provider1).toHaveBeenCalledTimes(1);
        expect(settled1).toBe(false);
        r1();
        await expect(waitPromise1).resolves.toBe(true);
        expect(settled1).toBe(true);

        const { promise: p2, resolve: r2 } = Promise.withResolvers<void>();
        const provider2 = vi.fn(() => p2);
        let settled2 = false;
        portModule.undoRecordingSettlementPort.setProvider(provider2);
        expect(portModule.undoRecordingSettlementPort.read('spec')).toBe(provider2);

        const waitPromise2 = portModule.undoRecordingSettlementPort.waitUntilSettled().then(() => {
            settled2 = true;
            return true;
        });
        expect(provider1).toHaveBeenCalledTimes(1);
        expect(provider2).toHaveBeenCalledTimes(1);
        expect(settled2).toBe(false);
        r2();
        await expect(waitPromise2).resolves.toBe(true);
        expect(settled2).toBe(true);
    });

    it('runs operation synchronously without waiting when waitIfSettling returns undefined', async () => {
        const portModule = await import('../undoRecordingSettlementPort');
        portModule.undoRecordingSettlementPort.setProvider(() => undefined);

        let ranSynchronously = false;
        const resultPromise = portModule.runAfterPendingRecordingSettlement(() => {
            ranSynchronously = true;
            return Promise.resolve('done');
        });

        expect(ranSynchronously).toBe(true);
        await expect(resultPromise).resolves.toBe('done');
    });

    it('waits for an in-flight settlement promise before invoking operation', async () => {
        const portModule = await import('../undoRecordingSettlementPort');
        const { promise, resolve } = Promise.withResolvers<void>();
        portModule.undoRecordingSettlementPort.setProvider(() => promise);

        let ran = false;
        const resultPromise = portModule.runAfterPendingRecordingSettlement(() => {
            ran = true;
            return Promise.resolve('after-settlement');
        });

        expect(ran).toBe(false);
        resolve();
        await expect(resultPromise).resolves.toBe('after-settlement');
        expect(ran).toBe(true);
    });

    it('propagates settlement rejection without invoking operation', async () => {
        const portModule = await import('../undoRecordingSettlementPort');
        const { promise, reject } = Promise.withResolvers<void>();
        const settlementError = new Error('settlement boom');
        portModule.undoRecordingSettlementPort.setProvider(() => promise);

        const operation = vi.fn(() => Promise.resolve('never'));
        const resultPromise = portModule.runAfterPendingRecordingSettlement(operation);

        reject(settlementError);
        await expect(resultPromise).rejects.toBe(settlementError);
        expect(operation).not.toHaveBeenCalled();
    });
});
