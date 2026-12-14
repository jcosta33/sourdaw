import { describe, it, expect, beforeEach } from 'vitest';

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
        p1.then(() => {
            settled1 = true;
        });

        portModule.undoRecordingSettlementPort.setProvider(() => p1);
        expect(portModule.undoRecordingSettlementPort.read('spec')).toBeTypeOf('function');

        const waitPromise = portModule.undoRecordingSettlementPort.waitUntilSettled();
        expect(settled1).toBe(false);
        r1();
        await waitPromise;
        expect(settled1).toBe(true);

        const { promise: p2, resolve: r2 } = Promise.withResolvers<void>();
        portModule.undoRecordingSettlementPort.setProvider(() => p2);
        const waitPromise2 = portModule.undoRecordingSettlementPort.waitUntilSettled();
        r2();
        await waitPromise2;
    });
});
