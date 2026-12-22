import { existsSync, statSync } from 'node:fs';

import { afterEach, describe, expect, it } from 'vitest';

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
