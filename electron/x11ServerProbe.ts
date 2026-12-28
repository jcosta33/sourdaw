/**
 * Whether a local X server completes a connection setup, which is what proves
 * one is there: a `DISPLAY` value or a socket file proves nothing.
 */
import { readFile, stat } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';

export type X11ProbeOptions = {
    readonly env: NodeJS.ProcessEnv;
    readonly hostName?: string;
    readonly socketPaths?: (display: string) => readonly string[];
    readonly timeoutMs?: number;
};

// GNOME starts XWayland on the first connection, so a live server can be slow
// to answer once. Only a server that accepts and never replies costs all of it.
const DEADLINE_MS = 2000;

const COOKIE_PROTOCOL = 'MIT-MAGIC-COOKIE-1';
const FAMILY_LOCAL = 256;
const FAMILY_WILD = 65_535;
const SETUP_SUCCESS = 1;
const REPLY_HEADER_BYTES = 8;

type Authorization = {
    readonly name: Buffer;
    readonly data: Buffer;
};

const NO_AUTHORIZATION: Authorization = { name: Buffer.alloc(0), data: Buffer.alloc(0) };

/**
 * The display number of a local `DISPLAY` value Chromium can open, or undefined
 * for any other. libxcb 1.16 and later cannot parse `unix:N`, and Chromium fails
 * on a screen the server lacks, so only screen 0 is safe to restart for.
 */
const localDisplayNumber = (display: string | undefined): string | undefined =>
    display?.match(/^:(\d+)(?:\.0)?$/u)?.[1];

/** Linux X servers listen on the abstract name as well as on the file. */
export const x11SocketPaths = (display: string): readonly string[] => [
    `\0/tmp/.X11-unix/X${display}`,
    `/tmp/.X11-unix/X${display}`,
];

/**
 * The cookie an Xauthority file holds for this display. Each entry is a family
 * followed by four counted byte strings: address, display number, protocol name
 * and data. A truncated entry ends the reading, as it does for Xlib.
 */
const findCookie = (file: Buffer, hostName: string, display: string): Authorization => {
    let offset = 0;
    const readShort = (): number => {
        const value = file.readUInt16BE(offset);
        offset += 2;
        return value;
    };
    const readCounted = (): Buffer => {
        const length = readShort();
        if (offset + length > file.length) {
            throw new RangeError('truncated Xauthority entry');
        }
        const value = file.subarray(offset, offset + length);
        offset += length;
        return value;
    };

    try {
        while (offset < file.length) {
            const family = readShort();
            const address = readCounted().toString();
            const number = readCounted().toString();
            const name = readCounted();
            const data = readCounted();
            const isThisHost = family === FAMILY_WILD || (family === FAMILY_LOCAL && address === hostName);
            const isThisDisplay = number === '' || number === display;
            if (isThisHost && isThisDisplay && name.toString() === COOKIE_PROTOCOL) {
                return { name, data };
            }
        }
    } catch (error: unknown) {
        if (!(error instanceof RangeError)) {
            throw error;
        }
    }
    return NO_AUTHORIZATION;
};

const readAuthorization = async (
    env: NodeJS.ProcessEnv,
    hostName: string,
    display: string,
    signal: AbortSignal
): Promise<Authorization> => {
    const path = env.XAUTHORITY ?? join(env.HOME ?? homedir(), '.Xauthority');
    let file: Buffer;
    try {
        // Opening a FIFO blocks a libuv thread for ever, and no signal frees it.
        if (!(await stat(path)).isFile()) {
            return NO_AUTHORIZATION;
        }
        file = await readFile(path, { signal });
    } catch {
        // A server that needs no cookie still answers without one.
        return NO_AUTHORIZATION;
    }
    return findCookie(file, hostName, display);
};

const padded = (value: Buffer): Buffer => {
    const out = Buffer.alloc(Math.ceil(value.length / 4) * 4);
    value.copy(out);
    return out;
};

/** The X11 connection setup request, little-endian, protocol 11.0. */
const setupRequest = ({ name, data }: Authorization): Buffer => {
    const header = Buffer.alloc(12);
    header.write('l', 0, 'latin1');
    header.writeUInt16LE(11, 2);
    header.writeUInt16LE(name.length, 6);
    header.writeUInt16LE(data.length, 8);
    return Buffer.concat([header, padded(name), padded(data)]);
};

// The header counts the rest of the reply in four-byte units.
const isWholeReply = (reply: Buffer): boolean =>
    reply.length >= REPLY_HEADER_BYTES && reply.length >= REPLY_HEADER_BYTES + reply.readUInt16LE(6) * 4;

/** `not-listening` is the only answer after which libxcb tries the next name. */
type SetupOutcome = 'accepted' | 'rejected' | 'not-listening';

const answersSetup = (path: string, request: Buffer, signal: AbortSignal): Promise<SetupOutcome> =>
    new Promise((resolve) => {
        const socket = createConnection({ path });
        let reply = Buffer.alloc(0);
        const settle = (outcome: SetupOutcome): void => {
            signal.removeEventListener('abort', giveUp);
            socket.destroy();
            resolve(outcome);
        };
        const giveUp = (): void => settle('rejected');
        signal.addEventListener('abort', giveUp);
        socket.once('connect', () => socket.write(request));
        socket.on('data', (chunk) => {
            reply = Buffer.concat([reply, Buffer.from(chunk)]);
            if (reply[0] !== SETUP_SUCCESS) {
                settle('rejected');
            } else if (isWholeReply(reply)) {
                settle('accepted');
            }
        });
        socket.once('end', giveUp);
        socket.on('error', (error: NodeJS.ErrnoException) => {
            const nobodyListens = error.code === 'ENOENT' || error.code === 'ECONNREFUSED';
            settle(nobodyListens ? 'not-listening' : 'rejected');
        });
    });

const tryServer = async (options: X11ProbeOptions, signal: AbortSignal): Promise<boolean> => {
    const { env, hostName = hostname(), socketPaths = x11SocketPaths } = options;
    const display = localDisplayNumber(env.DISPLAY);
    if (display === undefined) {
        return false;
    }

    const request = setupRequest(await readAuthorization(env, hostName, display, signal));
    for (const path of socketPaths(display)) {
        if (signal.aborted) {
            return false;
        }
        try {
            const outcome = await answersSetup(path, request, signal);
            if (outcome !== 'not-listening') {
                return outcome === 'accepted';
            }
        } catch {
            // A name this runtime cannot connect to is one more path without a
            // server, so the next one is still tried.
            continue;
        }
    }
    return false;
};

/** Never rejects: every failure means no X server answered. */
export const probeX11Server = async (options: X11ProbeOptions): Promise<boolean> => {
    const deadline = new AbortController();
    const expired = new Promise<boolean>((resolve) => {
        deadline.signal.addEventListener('abort', () => resolve(false));
    });
    const timer = setTimeout(() => deadline.abort(), options.timeoutMs ?? DEADLINE_MS);

    try {
        return await Promise.race([tryServer(options, deadline.signal), expired]);
    } catch {
        return false;
    } finally {
        clearTimeout(timer);
        deadline.abort();
    }
};
