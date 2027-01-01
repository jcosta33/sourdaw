import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installProviderHostGuard, type ProviderHostGuard } from '../providerHostGuard';

const fetchTransport = vi.fn<typeof fetch>(async () => new Response('{}'));
const openTransport = vi.fn();
const socketTransport = vi.fn();

function scriptedOpen(this: XMLHttpRequest, ...args: unknown[]): void {
    openTransport(...args);
}

class ScriptedWebSocket {
    constructor(...args: unknown[]) {
        socketTransport(...args);
    }
}

let savedXhrOpen: XMLHttpRequest['open'];
let guard: ProviderHostGuard;

beforeEach(() => {
    vi.clearAllMocks();
    savedXhrOpen = XMLHttpRequest.prototype.open;
    vi.stubGlobal('fetch', fetchTransport);
    XMLHttpRequest.prototype.open = scriptedOpen;
    vi.stubGlobal('WebSocket', ScriptedWebSocket);
    guard = installProviderHostGuard();
});

afterEach(() => {
    guard.restore();
    XMLHttpRequest.prototype.open = savedXhrOpen;
    vi.unstubAllGlobals();
});

describe('fetch guard', () => {
    it('refuses remote string, URL, and Request inputs and returns an immutable attempts copy', async () => {
        const remoteUrl = new URL('http://api.remote.example/v1');
        const remoteRequest = new Request('https://cdn.remote.example/asset');

        await expect(fetch('https://remote.example/one')).rejects.toThrow(TypeError);
        await expect(fetch(remoteUrl)).rejects.toThrow(TypeError);
        await expect(fetch(remoteRequest)).rejects.toThrow(TypeError);

        expect(fetchTransport).not.toHaveBeenCalled();
        const recorded = guard.attempts();
        expect(recorded).toEqual([
            'https://remote.example/one',
            'http://api.remote.example/v1',
            'https://cdn.remote.example/asset',
        ]);

        Reflect.set(recorded, 0, 'https://tampered.example');
        expect(guard.attempts()).toEqual([
            'https://remote.example/one',
            'http://api.remote.example/v1',
            'https://cdn.remote.example/asset',
        ]);
    });

    it('forwards local, non-network, and unparseable URL inputs without recording attempts', async () => {
        await fetch('http://localhost/local');
        await fetch(new URL('https://127.0.0.1:8443/loopback'));
        await fetch('data:text/plain,hello');
        await fetch('blob:https://app.example/1234');
        await fetch('http://[invalid');

        expect(fetchTransport).toHaveBeenCalledTimes(5);
        expect(guard.attempts()).toEqual([]);
    });
});

describe('XMLHttpRequest guard', () => {
    it('refuses remote open calls and forwards local calls with exact arguments', () => {
        expect(() => new XMLHttpRequest().open('GET', 'https://remote.example/xhr')).toThrow(TypeError);
        expect(openTransport).not.toHaveBeenCalled();
        expect(guard.attempts()).toEqual(['https://remote.example/xhr']);

        new XMLHttpRequest().open('POST', 'http://127.0.0.1/xhr', true);

        expect(openTransport).toHaveBeenCalledWith('POST', 'http://127.0.0.1/xhr', true);
        expect(guard.attempts()).toEqual(['https://remote.example/xhr']);
    });
});

describe('WebSocket guard', () => {
    it('refuses remote connections and forwards local string and URL calls with protocols', () => {
        expect(() => new WebSocket('wss://remote.example/ws')).toThrow(TypeError);
        expect(socketTransport).not.toHaveBeenCalled();
        expect(guard.attempts()).toEqual(['wss://remote.example/ws']);

        const localUrl = new URL('wss://localhost:9000/stream');
        new WebSocket('ws://127.0.0.1/stream');
        new WebSocket(localUrl, ['v1', 'v2']);

        expect(socketTransport).toHaveBeenNthCalledWith(1, 'ws://127.0.0.1/stream');
        expect(socketTransport).toHaveBeenNthCalledWith(2, localUrl, ['v1', 'v2']);
        expect(guard.attempts()).toEqual(['wss://remote.example/ws']);
    });
});

describe('restore', () => {
    it('restores the pre-guard fetch, XMLHttpRequest.prototype.open, and WebSocket references', () => {
        expect(globalThis.fetch).not.toBe(fetchTransport);
        expect(XMLHttpRequest.prototype.open).not.toBe(scriptedOpen);
        expect(globalThis.WebSocket).not.toBe(ScriptedWebSocket);

        guard.restore();

        expect(globalThis.fetch).toBe(fetchTransport);
        expect(XMLHttpRequest.prototype.open).toBe(scriptedOpen);
        expect(globalThis.WebSocket).toBe(ScriptedWebSocket);
    });
});
