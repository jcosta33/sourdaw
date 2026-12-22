import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { startNestedWaylandCompositor, type NestedCompositor } from '../nestedWaylandCompositor';

/**
 * Stands in for Weston: a real process that listens where the options say and
 * answers only a `wl_display.sync` request.
 */
const ANSWERING_COMPOSITOR = `
const { createServer } = require('node:net');
const socket = process.argv.find((argument) => argument.startsWith('--socket=')).slice('--socket='.length);
process.stdout.write('options ' + process.argv.slice(1).join(' ') + '\\n');
createServer((client) => {
    client.on('data', (request) => {
        const isSync = request.length === 12 && request.readUInt32LE(0) === 1 && request.readUInt32LE(4) === 12 << 16;
        if (isSync) client.write(Buffer.alloc(12));
    });
}).listen(process.env.XDG_RUNTIME_DIR + '/' + socket);
`;

const fake = (code: string) => ({ file: process.execPath, args: ['-e', code, '--'] });
const running: NestedCompositor[] = [];

afterEach(async () => {
    for (const compositor of running.splice(0)) {
        await compositor.stop();
    }
});

const isAlive = (pid: number): boolean => {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
};

const pidIn = (text: string): number => Number(/pid=(\d+)/u.exec(text)?.[1]);

async function failureOf(started: Promise<NestedCompositor>): Promise<string> {
    try {
        running.push(await started);
    } catch (error) {
        return String(error);
    }
    throw new Error('the compositor started');
}

describe('startNestedWaylandCompositor', () => {
    it('is ready once its socket answers, in a private folder with a short path', async () => {
        const compositor = await startNestedWaylandCompositor({ command: fake(ANSWERING_COMPOSITOR) });
        running.push(compositor);
        const { XDG_RUNTIME_DIR, WAYLAND_DISPLAY } = compositor.env;

        expect(statSync(XDG_RUNTIME_DIR).mode & 0o777).toBe(0o700);
        expect(`${XDG_RUNTIME_DIR}/${WAYLAND_DISPLAY}`.length).toBeLessThan(108);
        expect(compositor.output()).toContain(
            '--backend=x11-backend.so --use-pixman --no-config --idle-time=0 --socket=sourdaw-smoke'
        );
    });

    it('ends its process and removes its folder when stopped, twice over', async () => {
        const compositor = await startNestedWaylandCompositor({
            command: fake(`process.stdout.write('pid=' + process.pid + '\\n');${ANSWERING_COMPOSITOR}`),
        });
        const pid = pidIn(compositor.output());
        expect(isAlive(pid)).toBe(true);

        await compositor.stop();
        await compositor.stop();

        expect(isAlive(pid)).toBe(false);
        expect(existsSync(compositor.env.XDG_RUNTIME_DIR)).toBe(false);
    });

    it('reports the exit and the output of a compositor that gives up', async () => {
        const message = await failureOf(
            startNestedWaylandCompositor({
                command: fake(`process.stderr.write('fatal: no display\\n'); process.exit(3);`),
            })
        );

        expect(message).toContain('exited with code 3');
        expect(message).toContain('fatal: no display');
    });

    it('times out on a socket that accepts but never answers, and ends the process', async () => {
        const silent = `
process.stdout.write('pid=' + process.pid + '\\n');
require('node:net').createServer(() => {}).listen(process.env.XDG_RUNTIME_DIR + '/sourdaw-smoke');
`;
        const message = await failureOf(startNestedWaylandCompositor({ command: fake(silent), readyTimeoutMs: 1_500 }));

        expect(message).toContain('did not answer a client');
        expect(message).toContain('within 1500 ms');
        expect(isAlive(pidIn(message))).toBe(false);
    });

    it('reports a compositor that is not installed', async () => {
        const message = await failureOf(
            startNestedWaylandCompositor({ command: { file: '/nonexistent/weston', args: [] } })
        );

        expect(message).toContain('could not be started');
        expect(message).toContain('ENOENT');
    });
});

const MODULE_URL = pathToFileURL(join(import.meta.dirname, '../nestedWaylandCompositor.ts')).href;
const WAIT = { timeout: 10_000 };

type Driver = {
    readonly child: ChildProcess;
    readonly output: () => string;
    /** The compositor's process and folder, once it has started. */
    readonly compositor: () => Promise<{ readonly pid: number; readonly runtimeDir: string }>;
};

const driverCleanups: (() => void)[] = [];

afterEach(() => {
    for (const cleanUp of driverCleanups.splice(0)) {
        cleanUp();
    }
});

/** A separate process that starts a fake compositor, as the packaged smoke starts Weston. */
function startDriver(compositorCode: string, afterStart = ''): Driver {
    const directory = mkdtempSync(join(tmpdir(), 'compositor-driver-'));
    const report = join(directory, 'compositor.json');
    const command = fake(
        `require('node:fs').writeFileSync(${JSON.stringify(report)}, ` +
            `JSON.stringify({ pid: process.pid, runtimeDir: process.env.XDG_RUNTIME_DIR }));${compositorCode}`
    );
    const code = `
const { startNestedWaylandCompositor } = await import(${JSON.stringify(MODULE_URL)});
await startNestedWaylandCompositor({ command: ${JSON.stringify(command)} });
${afterStart}
process.stdout.write('started\\n');
setInterval(() => {}, 1000);
`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
        stdio: ['ignore', 'pipe', 'inherit'],
    });
    const collected: string[] = [];
    child.stdout?.on('data', (chunk: Buffer) => collected.push(chunk.toString('utf8')));
    const read = (): { pid: number; runtimeDir: string } => JSON.parse(readFileSync(report, 'utf8'));
    driverCleanups.push(() => {
        child.kill('SIGKILL');
        if (existsSync(report)) {
            const { pid, runtimeDir } = read();
            if (isAlive(pid)) {
                process.kill(pid, 'SIGKILL');
            }
            rmSync(runtimeDir, { recursive: true, force: true });
        }
        rmSync(directory, { recursive: true, force: true });
    });
    return { child, output: () => collected.join(''), compositor: () => vi.waitFor(read, WAIT) };
}

async function expectEnded(driver: Driver, signal: NodeJS.Signals): Promise<void> {
    const { pid, runtimeDir } = await driver.compositor();
    await vi.waitFor(() => expect(driver.child.signalCode).toBe(signal), WAIT);
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), WAIT);
    expect(existsSync(runtimeDir)).toBe(false);
}

describe('a signal to the driver of a nested compositor', () => {
    it.each(['SIGINT', 'SIGTERM'] as const)(
        'ends the compositor, removes its folder and still ends the driver by %s',
        async (signal) => {
            const driver = startDriver(ANSWERING_COMPOSITOR);
            await vi.waitFor(() => expect(driver.output()).toContain('started'), WAIT);

            driver.child.kill(signal);

            await expectEnded(driver, signal);
        },
        30_000
    );

    it('does the same while the compositor is still starting', async () => {
        const driver = startDriver('setInterval(() => {}, 1000);');
        await driver.compositor();

        driver.child.kill('SIGTERM');

        await expectEnded(driver, 'SIGTERM');
    }, 30_000);

    it('leaves another listener to finish its teardown and end the driver', async () => {
        const otherTeardown = `
const teardown = () => {
    process.stdout.write('teardown began\\n');
    setTimeout(() => {
        process.stdout.write('teardown finished\\n');
        process.off('SIGTERM', teardown);
        process.kill(process.pid, 'SIGTERM');
    }, 200);
};
process.on('SIGTERM', teardown);
`;
        const driver = startDriver(ANSWERING_COMPOSITOR, otherTeardown);
        await vi.waitFor(() => expect(driver.output()).toContain('started'), WAIT);

        driver.child.kill('SIGTERM');

        await expectEnded(driver, 'SIGTERM');
        await vi.waitFor(() => expect(driver.output()).toBe('started\nteardown began\nteardown finished\n'), WAIT);
    }, 30_000);

    it('is no longer handled once the compositor is stopped', async () => {
        const listeners = () => [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];
        const before = listeners();
        const compositor = await startNestedWaylandCompositor({ command: fake(ANSWERING_COMPOSITOR) });
        running.push(compositor);
        expect(listeners()).toEqual(before.map((count) => count + 1));

        await compositor.stop();

        expect(listeners()).toEqual(before);
    });
});
