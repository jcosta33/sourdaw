import { expect, it, vi } from 'vitest';

import { fetchTransport, openTransport, socketTransport } from './providerHostTransports';

it('blocks remote transports and forwards local transports', async () => {
    await expect(fetch('https://remote.example/probe')).rejects.toThrow(/remote host remote\.example/u);
    expect(() => new XMLHttpRequest().open('GET', 'https://remote.example/probe')).toThrow(
        /remote host remote\.example/u
    );
    expect(() => new WebSocket('wss://remote.example/probe')).toThrow(/remote host remote\.example/u);
    expect(fetchTransport).not.toHaveBeenCalled();
    expect(openTransport).not.toHaveBeenCalled();
    expect(socketTransport).not.toHaveBeenCalled();

    await fetch('http://localhost/probe');
    new XMLHttpRequest().open('GET', 'http://127.0.0.1/probe');
    new WebSocket('ws://localhost/probe');
    expect(fetchTransport).toHaveBeenCalledOnce();
    expect(openTransport).toHaveBeenCalledWith('GET', 'http://127.0.0.1/probe');
    expect(socketTransport).toHaveBeenCalledWith('ws://localhost/probe');
});

it('allows specs to replace fetch and restores the shared guard afterward', async () => {
    const initialTransportCalls = fetchTransport.mock.calls.length;
    const customFetch = vi.fn<typeof fetch>(async () => new Response('{}'));
    vi.stubGlobal('fetch', customFetch);
    try {
        await fetch('https://remote.example/override');
        expect(customFetch).toHaveBeenCalledOnce();
        expect(customFetch).toHaveBeenCalledWith('https://remote.example/override');
        expect(fetchTransport).toHaveBeenCalledTimes(initialTransportCalls);
    } finally {
        vi.unstubAllGlobals();
    }

    await expect(fetch('https://remote.example/after-unstub')).rejects.toThrow(/remote host remote\.example/u);
    expect(fetchTransport).toHaveBeenCalledTimes(initialTransportCalls);
});
