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

vi.stubGlobal('fetch', fetchTransport);
vi.stubGlobal('XMLHttpRequest', ScriptedXmlHttpRequest);
vi.stubGlobal('WebSocket', ScriptedWebSocket);
