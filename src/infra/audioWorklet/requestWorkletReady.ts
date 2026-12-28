import { createReadyHandshake } from './workletInitShared';

type WorkletReadyOptions = {
    signal?: AbortSignal;
    readyMessageType?: string;
};

export async function requestWorkletReady(
    node: AudioWorkletNode,
    request: object,
    operation: string,
    { signal, readyMessageType }: WorkletReadyOptions = {}
): Promise<void> {
    signal?.throwIfAborted();
    const handshake = createReadyHandshake({ pluginName: operation, readyMessageType });
    const onMessage = (event: MessageEvent): void => {
        handshake.onMessage(event);
    };
    const onProcessorError = (): void => {
        handshake.reject(new Error(`${operation}: audio worklet processor failed`));
    };
    const onAbort = (): void => {
        const reason: unknown = signal?.reason;
        handshake.reject(reason instanceof Error ? reason : new Error(`${operation} cancelled`));
    };

    node.port.addEventListener('message', onMessage);
    node.port.addEventListener('messageerror', onProcessorError);
    node.addEventListener('processorerror', onProcessorError);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
        try {
            node.port.start();
            node.port.postMessage(request);
        } catch (error) {
            handshake.reject(error instanceof Error ? error : new Error(String(error)));
        }
        await handshake.promise;
    } finally {
        signal?.removeEventListener('abort', onAbort);
        node.removeEventListener('processorerror', onProcessorError);
        node.port.removeEventListener('messageerror', onProcessorError);
        node.port.removeEventListener('message', onMessage);
    }
}
