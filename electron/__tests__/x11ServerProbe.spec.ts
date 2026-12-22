import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, constants, existsSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { probeX11Server, x11SocketPaths } from '../x11ServerProbe.js';

const HOST = 'studio';
const FAMILY_LOCAL = 256;
const FAMILY_WILD = 65_535;
const PROTOCOL = 'MIT-MAGIC-COOKIE-1';

const short = (value: number): Buffer => Buffer.from([value >> 8, value & 0xff]);
const counted = (value: Buffer | string): Buffer => {
    const bytes = Buffer.from(value);
    return Buffer.concat([short(bytes.length), bytes]);
};
const entry = (family: number, address: string, display: string, protocol: string, data: Buffer): Buffer =>
    Buffer.concat([short(family), counted(address), counted(display), counted(protocol), counted(data)]);

const cookie = (fill: number): Buffer => Buffer.alloc(16, fill);

const reply = (status: number, extraWords: number): Buffer => {
    const header = Buffer.from([status, 0, 11, 0, 0, 0, extraWords, 0]);
    return Buffer.concat([header, Buffer.alloc(extraWords * 4)]);
};

type Behaviour = (socket: Socket, request: Buffer) => void;

let directory = '';
const servers: Server[] = [];
const openSockets: Socket[] = [];

const listen = async (name: string, behaviour: Behaviour): Promise<string> => {
    const path = join(directory, name);
    const server = createServer((socket) => {
        openSockets.push(socket);
        socket.on('error', () => undefined);
        socket.once('data', (request) => behaviour(socket, Buffer.from(request)));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(path, resolve));
    return path;
};

const probe = (path: string, env: NodeJS.ProcessEnv = {}, timeoutMs?: number): Promise<boolean> =>
    probeX11Server({
        env: { DISPLAY: ':7', XAUTHORITY: join(directory, 'authority'), ...env },
        hostName: HOST,
        socketPaths: () => [path],
        timeoutMs,
    });

/** Run one probe against an accepting server and return what it sent. */
const requestSent = async (env: NodeJS.ProcessEnv = {}): Promise<Buffer> => {
    let sent: Buffer = Buffer.alloc(0);
    const path = await listen('request', (socket, request) => {
        sent = request;
        socket.end(reply(1, 0));
    });
    await expect(probe(path, env)).resolves.toBe(true);
    return sent;
};

/** Lets a reader still blocked in opening the FIFO finish, so a failure cannot hang the run. */
const releaseReader = (fifo: string): void => {
    try {
        closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
    } catch (error: unknown) {
        // ENXIO: nobody is waiting to read.
        if (!(error instanceof Error && 'code' in error && error.code === 'ENXIO')) {
            throw error;
        }
    }
};

/** A socket file whose server died without removing it, which refuses connections. */
const abandonedSocket = (name: string): string => {
    const path = join(directory, name);
    const code = `require('node:net').createServer().listen(${JSON.stringify(path)}, () => process.exit(0));`;
    spawnSync(process.execPath, ['-e', code]);
    return path;
};

const withoutCookie = Buffer.from([0x6c, 0, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const withCookie = (data: Buffer): Buffer =>
    Buffer.concat([
        Buffer.from([0x6c, 0, 11, 0, 0, 0, PROTOCOL.length, 0, data.length, 0, 0, 0]),
        Buffer.from(`${PROTOCOL}\0\0`),
        data,
    ]);

beforeEach(() => {
    // A Unix socket path is short; the guard's TMPDIR is not.
    directory = mkdtempSync('/tmp/x11-probe-');
});

afterEach(async () => {
    for (const socket of openSockets.splice(0)) {
        socket.destroy();
    }
    await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
    rmSync(directory, { recursive: true, force: true });
});

describe('probeX11Server', () => {
    it('finds a server that accepts the connection setup', async () => {
        await expect(requestSent()).resolves.toEqual(withoutCookie);
    });

    it('waits for a success reply that arrives in pieces', async () => {
        const whole = reply(1, 2);
        const path = await listen('pieces', (socket) => {
            socket.write(whole.subarray(0, 3), () => {
                setTimeout(() => socket.end(whole.subarray(3)), 5);
            });
        });

        await expect(probe(path)).resolves.toBe(true);
    });

    it.each([
        { answer: 'a refusal', send: reply(0, 0) },
        { answer: 'an authentication demand', send: reply(2, 0) },
        { answer: 'an incomplete header', send: reply(1, 0).subarray(0, 4) },
        { answer: 'a header promising more than it sends', send: reply(1, 2).subarray(0, 8) },
        { answer: 'fewer words than its header counts', send: reply(1, 2).subarray(0, 10) },
        { answer: 'nothing before closing', send: Buffer.alloc(0) },
    ])('finds no server in one that sends $answer', async ({ send }) => {
        const path = await listen('bad', (socket) => socket.end(send));

        await expect(probe(path)).resolves.toBe(false);
    });

    it('gives up on a server that never replies and closes its connection', async () => {
        const closed = vi.fn();
        const path = await listen('silent', (socket) => socket.once('close', closed));

        await expect(probe(path, {}, 100)).resolves.toBe(false);

        await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
    });

    it('shares one deadline between the socket names', async () => {
        const first = vi.fn();
        const second = vi.fn();
        const paths = [await listen('one', first), await listen('two', second)];

        await expect(
            probeX11Server({ env: { DISPLAY: ':7', HOME: directory }, socketPaths: () => paths, timeoutMs: 100 })
        ).resolves.toBe(false);

        expect(first).toHaveBeenCalledOnce();
        expect(second).not.toHaveBeenCalled();
    });

    it('waits two seconds for a reply when no timeout is given', async () => {
        const path = await listen('silent', () => undefined);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            const answered = vi.fn();
            void probe(path).then(answered);

            await vi.advanceTimersByTimeAsync(1999);
            expect(answered).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1);
            expect(answered).toHaveBeenCalledExactlyOnceWith(false);
        } finally {
            vi.useRealTimers();
        }
    });

    const finalAnswers: readonly { readonly answer: string; readonly behaviour: Behaviour }[] = [
        { answer: 'refuses the setup', behaviour: (socket) => socket.end(reply(0, 0)) },
        { answer: 'closes without a word', behaviour: (socket) => socket.end() },
    ];

    it.each(finalAnswers)('does not try the next name after a server that $answer', async ({ behaviour }) => {
        const second = vi.fn<Behaviour>((socket) => socket.end(reply(1, 0)));
        const paths = [await listen('one', behaviour), await listen('two', second)];

        await expect(
            probeX11Server({ env: { DISPLAY: ':7', HOME: directory }, socketPaths: () => paths })
        ).resolves.toBe(false);

        expect(second).not.toHaveBeenCalled();
    });

    it('tries the next socket name when nobody listens on the first', async () => {
        const abandoned = abandonedSocket('abandoned');
        const path = await listen('second', (socket) => socket.end(reply(1, 0)));
        expect(existsSync(abandoned)).toBe(true);

        await expect(
            probeX11Server({ env: { DISPLAY: ':7', HOME: directory }, socketPaths: () => [abandoned, path] })
        ).resolves.toBe(true);
    });

    it('takes any other connect error as final', async () => {
        writeFileSync(join(directory, 'file'), '');
        const second = vi.fn<Behaviour>((socket) => socket.end(reply(1, 0)));
        // ENOTDIR: neither a missing name nor a refused connection.
        const paths = [join(directory, 'file', 'socket'), await listen('two', second)];

        await expect(
            probeX11Server({ env: { DISPLAY: ':7', HOME: directory }, socketPaths: () => paths })
        ).resolves.toBe(false);

        expect(second).not.toHaveBeenCalled();
    });

    it('finds no server behind a socket that does not exist', async () => {
        await expect(probe(join(directory, 'missing'))).resolves.toBe(false);
    });

    it('tries the next socket name when the first one cannot be connected', async () => {
        const path = await listen('second', (socket) => socket.end(reply(1, 0)));

        await expect(
            probeX11Server({
                env: { DISPLAY: ':7', HOME: directory },
                socketPaths: () => [join(directory, 'missing'), path],
            })
        ).resolves.toBe(true);
    });

    it('asks for the abstract name before the socket file', () => {
        expect(x11SocketPaths('3')).toEqual(['\0/tmp/.X11-unix/X3', '/tmp/.X11-unix/X3']);
    });

    it.each([
        { display: ':7', number: '7' },
        { display: ':12.0', number: '12' },
    ])('connects to local display $number for DISPLAY=$display', async ({ display, number }) => {
        const socketPaths = vi.fn(() => []);

        await probeX11Server({ env: { DISPLAY: display, HOME: directory }, socketPaths });

        expect(socketPaths).toHaveBeenCalledExactlyOnceWith(number);
    });

    it.each([
        undefined,
        '',
        'studio:0',
        'localhost:10.0',
        '10.0.0.2:0',
        ':',
        ':x',
        ':0.',
        'unix:',
        'unix:0',
        ':0.1',
        ':12.1',
    ])('never connects for DISPLAY=%s', async (display) => {
        const socketPaths = vi.fn(() => []);

        await expect(probeX11Server({ env: { DISPLAY: display }, socketPaths })).resolves.toBe(false);

        expect(socketPaths).not.toHaveBeenCalled();
    });

    it.each([
        { match: 'this host and display', family: FAMILY_LOCAL, address: HOST, display: '7' },
        { match: 'any host', family: FAMILY_WILD, address: '', display: '7' },
        { match: 'any display', family: FAMILY_LOCAL, address: HOST, display: '' },
    ])('sends the cookie of the entry for $match', async ({ family, address, display }) => {
        writeFileSync(
            join(directory, 'authority'),
            Buffer.concat([
                entry(FAMILY_LOCAL, 'elsewhere', '7', PROTOCOL, cookie(1)),
                entry(FAMILY_LOCAL, HOST, '8', PROTOCOL, cookie(2)),
                entry(FAMILY_LOCAL, HOST, '7', 'XDM-AUTHORIZATION-1', cookie(3)),
                entry(0, HOST, '7', PROTOCOL, cookie(4)),
                entry(family, address, display, PROTOCOL, cookie(5)),
            ])
        );

        await expect(requestSent()).resolves.toEqual(withCookie(cookie(5)));
    });

    it('connects without a cookie, and without opening it, when XAUTHORITY names a FIFO', async () => {
        const fifo = join(directory, 'fifo');
        execFileSync('mkfifo', [fifo]);
        try {
            await expect(requestSent({ XAUTHORITY: fifo })).resolves.toEqual(withoutCookie);
        } finally {
            releaseReader(fifo);
        }
    });

    it('reads ~/.Xauthority when XAUTHORITY is unset', async () => {
        writeFileSync(join(directory, '.Xauthority'), entry(FAMILY_LOCAL, HOST, '7', PROTOCOL, cookie(6)));

        await expect(requestSent({ XAUTHORITY: undefined, HOME: directory })).resolves.toEqual(withCookie(cookie(6)));
    });

    it.each([
        { file: 'no matching entry', contents: entry(FAMILY_LOCAL, 'elsewhere', '7', PROTOCOL, cookie(1)) },
        {
            file: 'a truncated entry',
            contents: entry(FAMILY_LOCAL, HOST, '7', PROTOCOL, cookie(1)).subarray(0, -4),
        },
        { file: 'a lone byte', contents: Buffer.alloc(1) },
    ])('connects without a cookie when the file holds $file', async ({ contents }) => {
        writeFileSync(join(directory, 'authority'), contents);

        await expect(requestSent()).resolves.toEqual(withoutCookie);
    });
});
