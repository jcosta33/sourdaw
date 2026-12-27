import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type Page } from 'playwright';
import { afterEach, expect, it, vi } from 'vitest';

import { captureReferencePair } from '../desktopGrandBouleReferenceTap.ts';

const directories: string[] = [];
afterEach(() => {
    for (const directory of directories.splice(0)) {
        rmSync(directory, { recursive: true, force: true });
    }
});

function fixture(script: string, native = false) {
    const directory = mkdtempSync(join(tmpdir(), 'reference-return-'));
    directories.push(directory);
    const helper = join(directory, 'helper');
    if (native) {
        const source = join(directory, 'helper.c');
        writeFileSync(source, script);
        const build = spawnSync(
            'cc',
            ['-Wall', '-Wextra', '-Werror', '-I', join(process.cwd(), 'scripts'), source, '-o', helper],
            { timeout: 10_000 }
        );
        if (build.error) {
            throw build.error;
        }
        if (build.status !== 0) {
            throw new Error(`Native fixture compilation failed: ${build.stderr.toString()}`);
        }
    } else {
        writeFileSync(helper, `#!/usr/bin/env node\n${script}\n`, { mode: 0o700 });
    }
    const page = {
        context: () => ({
            browser: () => ({
                newBrowserCDPSession: async () => ({
                    send: async () => ({ processInfo: [{ type: 'browser', id: process.pid }] }),
                    detach: async () => {},
                }),
            }),
        }),
    } as unknown as Page;
    const observe = vi.fn(async () => {});
    return { result: captureReferencePair(page, process.execPath, helper, directory, observe), observe };
}

it('retains the independent return when stdout stalls before the return trace', async () => {
    const { result, observe } = fixture(`
        process.stdout.write('stage 1\\nstage 2\\nstage 3\\nstage 4\\ntrace source-create entered 1\\n');
        require('node:fs').writeSync(3, 'ente');
        setTimeout(() => require('node:fs').writeSync(3, 'red\\nreturned\\n'), 20);
        process.on('SIGTERM', () => process.exit(0));
        setInterval(() => {}, 1000);
    `);
    expect(await result).toMatchObject({
        state: 'unavailable',
        reason: 'tap-admission',
        startupFailure: 'timeout',
        startupTrace: [{ operation: 'source-create', phase: 'entered', elapsedMs: 1 }],
        independentEvidence: { sourceCreateReturn: 'observed', exitObservedBeforeDeadline: false },
    });
    expect(observe).not.toHaveBeenCalled();
}, 20_000);

it('keeps a missing return unknown and excludes a marker written during teardown', async () => {
    const { result, observe } = fixture(`
        process.stdout.write('trace source-create entered 1\\n');
        process.on('SIGTERM', () => { require('node:fs').writeSync(3, 'entered\\nreturned\\n'); process.exit(0); });
        setInterval(() => {}, 1000);
    `);
    expect(await result).toMatchObject({
        startupFailure: 'timeout',
        independentEvidence: { sourceCreateReturn: 'unknown', exitObservedBeforeDeadline: false },
    });
    expect(observe).not.toHaveBeenCalled();
}, 20_000);

it('keeps malformed independent output unknown', async () => {
    const { result } = fixture(`
        require('node:fs').writeSync(3, 'bad\\nreturned\\n');
        process.on('SIGTERM', () => process.exit(0));
        setInterval(() => {}, 1000);
    `);
    expect(await result).toMatchObject({
        startupFailure: 'timeout',
        independentEvidence: { sourceCreateReturn: 'unknown', exitObservedBeforeDeadline: false },
    });
}, 20_000);

it('records an actual early exit even while a descendant keeps stdout open', async () => {
    const { result, observe } = fixture(`
        const { spawn } = require('node:child_process');
        spawn(process.execPath, ['-e', 'setTimeout(() => {}, 13000)'], { stdio: ['ignore', 1, 'ignore'] });
        process.exit(4);
    `);
    expect(await result).toMatchObject({
        startupFailure: 'timeout',
        independentEvidence: { sourceCreateReturn: 'unknown', exitObservedBeforeDeadline: true },
    });
    expect(observe).not.toHaveBeenCalled();
}, 20_000);

it('observes exactly once after normal ready without changing the ordinary receipt', async () => {
    const { result, observe } = fixture(`
        require('node:fs').writeSync(3, 'entered\\nreturned\\n');
        process.stdout.write('ready\\n');
        process.on('SIGTERM', () => process.exit(1));
        setInterval(() => {}, 1000);
    `);
    expect(await result).toEqual({ state: 'unavailable', reason: 'tap-exit' });
    expect(observe).toHaveBeenCalledExactlyOnceWith();
}, 20_000);

it('reports unknown if the independent pipe closes without evidence', async () => {
    const { result, observe } = fixture(`
        require('node:fs').closeSync(3);
        process.on('SIGTERM', () => process.exit(0));
        setInterval(() => {}, 1000);
    `);
    expect(await result).toMatchObject({
        startupFailure: 'timeout',
        independentEvidence: {
            sourceCreateEntry: 'unknown',
            sourceCreateReturn: 'unknown',
            channelState: 'closed',
            exitObservedBeforeDeadline: false,
        },
    });
    expect(observe).not.toHaveBeenCalled();
}, 20_000);

it('rejects a return marker without an entry', async () => {
    const { result } = fixture(`
        require('node:fs').writeSync(3, 'returned\\n');
        process.exit(4);
    `);
    expect(await result).toMatchObject({
        startupFailure: 'process-tap-creation',
        independentEvidence: { sourceCreateEntry: 'unknown', sourceCreateReturn: 'unknown', channelState: 'malformed' },
    });
});

it('retains entry but marks a partial return at EOF malformed', async () => {
    const { result } = fixture(`
        require('node:fs').writeSync(3, 'entered\\nret');
        process.exit(4);
    `);
    expect(await result).toMatchObject({
        startupFailure: 'process-tap-creation',
        independentEvidence: {
            sourceCreateEntry: 'observed',
            sourceCreateReturn: 'unknown',
            channelState: 'malformed',
        },
    });
});

it.skipIf(process.platform !== 'darwin').each([
    { name: 'pending', writeReturn: false, returnState: 'unknown' },
    { name: 'returned', writeReturn: true, returnState: 'observed' },
])(
    'observes native source-create $name on the production fd',
    async ({ writeReturn, returnState }) => {
        const { result, observe } = fixture(
            `
        #include <signal.h>
        #include "desktopGrandBouleReturnChannel.h"
        int main(void) {
            if (armReturnChannel() != ReturnChannelArmed) return 3;
            if (returnChannelEntered(ReturnChannelArmed) != ReturnChannelSent) return 4;
            ${writeReturn ? 'if (returnChannelReturned(ReturnChannelArmed) != ReturnChannelSent) return 5;' : '(void)&returnChannelReturned;'}
            for (;;) pause();
        }
    `,
            true
        );
        expect(await result).toMatchObject({
            startupFailure: 'timeout',
            startupTrace: [],
            independentEvidence: {
                sourceCreateEntry: 'observed',
                sourceCreateReturn: returnState,
                channelState: 'open',
            },
        });
        expect(observe).not.toHaveBeenCalled();
    },
    20_000
);

it.skipIf(process.platform !== 'darwin')('categorizes an unavailable native descriptor', async () => {
    const { result } = fixture(
        `
        #include <stdio.h>
        #include "desktopGrandBouleReturnChannel.h"
        int main(void) {
            (void)&returnChannelEntered;
            (void)&returnChannelReturned;
            close(ReturnChannelFD);
            if (armReturnChannel() != ReturnChannelUnavailable) return 3;
            puts("return-channel unavailable");
            return 4;
        }
    `,
        true
    );
    expect(await result).toMatchObject({
        startupFailure: 'process-tap-creation',
        independentEvidence: {
            sourceCreateEntry: 'unknown',
            sourceCreateReturn: 'unknown',
            nativeChannelFaults: ['unavailable'],
        },
    });
});
