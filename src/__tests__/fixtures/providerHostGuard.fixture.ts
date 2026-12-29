import { expect, it } from 'vitest';

import { fetchTransport, openTransport, socketTransport } from './providerHostTransports';

it('blocks remote transports and forwards local transports', async () => {
    await expect(fetch('https://remote.example/probe')).rejects.toThrow(/remote host/u);
    expect(() => new XMLHttpRequest().open('GET', 'https://remote.example/probe')).toThrow(/remote host/u);
    expect(() => new WebSocket('wss://remote.example/probe')).toThrow(/remote host/u);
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
