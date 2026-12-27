/**
 * A Wayland compositor for a machine that has only an X server: Weston nested
 * in it as one window. The packaged smoke needs a real Wayland socket, so that
 * Chromium has a Wayland display to pick and to run on.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';

import { sleep } from './desktopLatencySleep.ts';

const SOCKET_NAME = 'sourdaw-smoke';
const READY_TIMEOUT_MS = 20_000;
const POLL_MS = 100;
const ROUND_TRIP_TIMEOUT_MS = 1_000;
const STOP_GRACE_MS = 5_000;
const OUTPUT_DRAIN_MS = 500;

// A Unix socket path is limited to 108 bytes, so the folder does not go under $TMPDIR.
const RUNTIME_ROOT = '/tmp';

const WESTON_ARGUMENTS = [
    '--backend=x11-backend.so',
    '--use-pixman',
    '--no-config',
    '--idle-time=0',
    `--socket=${SOCKET_NAME}`,
];

export type WaylandEnvironment = {
    readonly WAYLAND_DISPLAY: string;
    readonly XDG_RUNTIME_DIR: string;
};

export type NestedCompositor = {
    readonly env: WaylandEnvironment;
    /** Everything Weston has written so far. */
    readonly output: () => string;
    /**
     * Ends the Weston process started here and removes its folder. Safe to call
     * twice. Until then, SIGINT or SIGTERM to this process does the same.
     */
    readonly stop: () => Promise<void>;
};

export type CompositorOptions = {
    /** What to run; Weston's options follow these arguments. */
    readonly command?: { readonly file: string; readonly args: readonly string[] };
    readonly readyTimeoutMs?: number;
};

/**
 * One `wl_display.sync` round trip. The kernel accepts a connection as soon as
 * the socket listens, so only an answer shows the compositor is serving.
 */
function answersRoundTrip(path: string): Promise<boolean> {
    // Object 1 (wl_display), 12 bytes long, opcode 0 (sync), new callback object 2.
    const request = Buffer.alloc(12);
    request.writeUInt32LE(1, 0);
    request.writeUInt32LE(12 << 16, 4);
    request.writeUInt32LE(2, 8);
    return new Promise((resolve) => {
        const socket = createConnection({ path });
        const settle = (answered: boolean): void => {
            socket.destroy();
            resolve(answered);
        };
        socket.setTimeout(ROUND_TRIP_TIMEOUT_MS, () => settle(false));
        socket.once('connect', () => socket.write(request));
        socket.once('data', () => settle(true));
        socket.once('error', () => settle(false));
        socket.once('end', () => settle(false));
    });
}

/** Resolves true once `promise` settles, or false after `timeoutMs`. */
async function settlesWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise.then(() => true),
            new Promise<false>((resolve) => {
                timer = setTimeout(() => resolve(false), timeoutMs);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

function watch(child: ChildProcess) {
    const collected: string[] = [];
    let ending: string | undefined;
    const collect = (chunk: Buffer): void => {
        collected.push(chunk.toString('utf8'));
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    const ended = new Promise<void>((resolve) => {
        child.once('error', (error) => {
            ending = `could not be started: ${error.message}`;
            resolve();
        });
        child.once('exit', (code, signal) => {
            ending = `exited with code ${String(code)} and signal ${String(signal)}`;
            resolve();
        });
    });
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
    return { output: (): string => collected.join(''), ending: () => ending, ended, closed };
}

async function end(child: ChildProcess, watched: ReturnType<typeof watch>): Promise<void> {
    if (watched.ending() === undefined) {
        child.kill('SIGTERM');
        if (!(await settlesWithin(watched.ended, STOP_GRACE_MS))) {
            child.kill('SIGKILL');
            await watched.ended;
        }
    }
    // Weston's own helper clients inherit these pipes and can outlive it for a moment.
    await settlesWithin(watched.closed, OUTPUT_DRAIN_MS);
    child.stdout?.destroy();
    child.stderr?.destroy();
}

/**
 * Runs `teardown` when the driver is interrupted or terminated, then lets the
 * signal end the driver. While another listener remains, ending it is that
 * listener's job: a second delivery would cut its own teardown short.
 */
function installTeardownOnSignals(teardown: () => void): () => void {
    const signals = ['SIGINT', 'SIGTERM'] as const;
    const remove = (): void => {
        for (const signal of signals) {
            process.off(signal, handle);
        }
    };
    const handle = (signal: NodeJS.Signals): void => {
        teardown();
        remove();
        if (process.listenerCount(signal) === 0) {
            process.kill(process.pid, signal);
        }
    };
    for (const signal of signals) {
        process.on(signal, handle);
    }
    return remove;
}

export async function startNestedWaylandCompositor(options: CompositorOptions = {}): Promise<NestedCompositor> {
    const { command = { file: 'weston', args: [] }, readyTimeoutMs = READY_TIMEOUT_MS } = options;
    let runtimeDir = '';
    let child: ChildProcess | undefined;
    const removeSignalTeardown = installTeardownOnSignals(() => {
        // The driver is about to end, so there is no time for a graceful stop.
        child?.kill('SIGKILL');
        if (runtimeDir !== '') {
            rmSync(runtimeDir, { recursive: true, force: true });
        }
    });
    // Both calls are synchronous so that a signal cannot arrive between them and
    // find a folder or a process the teardown does not know about.
    // mkdtemp creates the folder 0700, which Wayland requires of XDG_RUNTIME_DIR.
    runtimeDir = mkdtempSync(join(RUNTIME_ROOT, 'sd-wl-'));
    const spawned = spawn(command.file, [...command.args, ...WESTON_ARGUMENTS], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, XDG_RUNTIME_DIR: runtimeDir },
    });
    child = spawned;
    const watched = watch(spawned);
    const stop = async (): Promise<void> => {
        await end(spawned, watched);
        await rm(runtimeDir, { recursive: true, force: true });
        removeSignalTeardown();
    };
    const fail = async (reason: string): Promise<never> => {
        await stop();
        throw new Error(`Weston ${reason}\n--- Weston output ---\n${watched.output().trim()}`);
    };

    const deadline = Date.now() + readyTimeoutMs;
    const socket = join(runtimeDir, SOCKET_NAME);
    for (;;) {
        const ending = watched.ending();
        if (ending !== undefined) {
            // The last lines Weston wrote can arrive after its exit.
            await settlesWithin(watched.closed, OUTPUT_DRAIN_MS);
            return fail(`${ending} before it answered a client`);
        }
        if (await answersRoundTrip(socket)) {
            break;
        }
        if (Date.now() >= deadline) {
            return fail(`did not answer a client on ${socket} within ${String(readyTimeoutMs)} ms`);
        }
        await sleep(POLL_MS);
    }
    return {
        env: { WAYLAND_DISPLAY: SOCKET_NAME, XDG_RUNTIME_DIR: runtimeDir },
        output: watched.output,
        stop,
    };
}
