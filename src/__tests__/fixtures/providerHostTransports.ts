import { vi } from 'vitest';

export const fetchTransport = vi.fn<typeof fetch>(async () => new Response('{}'));
export const openTransport = vi.fn();
export const socketTransport = vi.fn();

class ScriptedXmlHttpRequest {
    open(...args: unknown[]): void {
        openTransport(...args);
    }
}

class ScriptedWebSocket {
    constructor(...args: unknown[]) {
        socketTransport(...args);
    }
}

globalThis.fetch = fetchTransport;
globalThis.XMLHttpRequest = ScriptedXmlHttpRequest as unknown as typeof XMLHttpRequest;
globalThis.WebSocket = ScriptedWebSocket as unknown as typeof WebSocket;
