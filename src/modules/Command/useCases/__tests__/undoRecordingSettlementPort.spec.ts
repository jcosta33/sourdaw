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
});
