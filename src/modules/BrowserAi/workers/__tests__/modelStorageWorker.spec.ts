import { afterEach, describe, expect, it, vi } from 'vitest';

describe('modelStorageWorker entry', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.resetModules();
    });

    it('reports denied worker storage without transferring model bytes', async () => {
        const getDirectory = vi.fn().mockRejectedValue(new DOMException('denied', 'SecurityError'));
        const postMessage = vi.fn();
        const port = { postMessage: vi.fn(), close: vi.fn() };
        const worker: { onmessage?: (event: { data: unknown }) => void; postMessage: typeof postMessage } = {
            postMessage,
        };
        // Exercise the shipped entry handler in process with worker globals and a held Web Lock.
        vi.stubGlobal('navigator', {
            storage: { getDirectory },
            locks: {
                request: (_name: string, _options: unknown, callback: (lock: object) => Promise<void>) =>
                    Promise.resolve().then(() => callback({})),
            },
        });
        vi.stubGlobal('self', worker);
        await import('../modelStorageWorker');

        expect(worker.onmessage).toBeDefined();
        worker.onmessage?.({
            data: {
                type: 'read-model',
                requestId: 'denied',
                family: 'kokoro',
                modelId: 'model.onnx',
                destinationPort: port,
            },
        });

        await vi.waitFor(() =>
            expect(postMessage).toHaveBeenCalledWith({
                type: 'error',
                requestId: 'denied',
                name: 'SecurityError',
                message: 'denied',
            })
        );
        expect(getDirectory).toHaveBeenCalledOnce();
        expect(port.postMessage).toHaveBeenCalledExactlyOnceWith({
            type: 'model-error',
            name: 'SecurityError',
            message: 'denied',
        });
        expect(port.close).toHaveBeenCalledOnce();
    });
});
