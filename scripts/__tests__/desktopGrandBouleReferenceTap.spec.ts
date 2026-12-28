import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type Page } from 'playwright';
import { afterEach, expect, it, vi } from 'vitest';

import { captureReferencePair } from '../desktopGrandBouleReferenceTap.ts';

vi.mock('node:child_process', async (importOriginal) => {
    const real = await importOriginal<typeof import('node:child_process')>();
    return { ...real, spawn: vi.fn(real.spawn) };
});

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
        // The trusted delivery snapshot narrows PATH on Darwin; keep the PATH lookup elsewhere.
        const compiler = process.platform === 'darwin' ? '/usr/bin/cc' : 'cc';
        const build = spawnSync(
            compiler,
            ['-Wall', '-Wextra', '-Werror', '-fblocks', '-I', join(process.cwd(), 'scripts'), source, '-o', helper],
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

it('releases a descendant-held phase pipe on helper exit without delaying child close', async () => {
    const { result, observe } = fixture(`
        const { spawn } = require('node:child_process');
        spawn(process.execPath, ['-e', 'setTimeout(() => {}, 13000)'], { stdio: ['ignore', 'ignore', 'ignore', 'ignore', 4] });
        process.exit(4);
    `);
    expect(await result).toMatchObject({ startupFailure: 'process-tap-creation' });
    expect(observe).not.toHaveBeenCalled();
}, 20_000);

it.each([0, 5999])(
    'rejects an early phase sample at %i ms',
    async (elapsed) => {
        const { result, observe } = fixture(`
        require('node:fs').writeSync(4, 'phase entering ${elapsed}\\n');
        process.on('SIGTERM', () => process.exit(0));
        setInterval(() => {}, 1000);
    `);
        const receipt = await result;
        expect(receipt).toMatchObject({ startupFailure: 'timeout' });
        if (receipt.state !== 'unavailable' || receipt.reason !== 'tap-admission') {
            throw new Error('Expected admission failure');
        }
        expect(receipt.independentEvidence?.sourceCreatePhase).toBeUndefined();
        expect(observe).not.toHaveBeenCalled();
    },
    20_000
);

it.each(['not-entered', 'entering', 'returned-success', 'returned-error'])(
    'retains the bounded phase sample %s',
    async (phase) => {
        const { result, observe } = fixture(`
        require('node:fs').writeSync(4, 'phase ${phase} 6000\\n');
        process.on('SIGTERM', () => process.exit(0));
        setInterval(() => {}, 1000);
    `);
        expect(await result).toMatchObject({
            startupFailure: 'timeout',
            independentEvidence: { sourceCreatePhase: { phase, elapsedMs: 6000 } },
        });
        expect(observe).not.toHaveBeenCalled();
    },
    20_000
);

it('retains an entering phase even when fd3 later reports return', async () => {
    const { result } = fixture(`
        require('node:fs').writeSync(4, 'phase entering 6000\\n');
        setTimeout(() => require('node:fs').writeSync(3, 'entered\\nreturned\\n'), 50);
        process.on('SIGTERM', () => process.exit(0));
        setInterval(() => {}, 1000);
    `);
    expect(await result).toMatchObject({
        independentEvidence: {
            sourceCreateReturn: 'observed',
            sourceCreatePhase: { phase: 'entering', elapsedMs: 6000 },
        },
    });
}, 20_000);

it('excludes a phase emitted only after teardown begins', async () => {
    const { result } = fixture(`
        process.on('SIGTERM', () => { try { require('node:fs').writeSync(4, 'phase entering 6000\\n'); } catch {} process.exit(0); });
        setInterval(() => {}, 1000);
    `);
    const receipt = await result;
    expect(receipt).toMatchObject({ startupFailure: 'timeout' });
    expect(receipt).not.toHaveProperty('independentEvidence.sourceCreatePhase');
}, 20_000);

it.skipIf(process.platform !== 'darwin')(
    'observes the production phase sampler at its six-second delay',
    async () => {
        const { result, observe } = fixture(
            `
        #include <signal.h>
        #include "desktopGrandBoulePhaseChannel.h"
        int main(void) {
            uint64_t origin = clock_gettime_nsec_np(CLOCK_MONOTONIC) / 1000000;
            schedulePhaseSample(origin, PhaseDelayNs);
            phaseEntered();
            for (;;) pause();
        }
    `,
            true
        );
        const receipt = await result;
        expect(receipt).toMatchObject({
            startupFailure: 'timeout',
            startupTrace: [],
            independentEvidence: {
                sourceCreateReturn: 'unknown',
                sourceCreatePhase: { phase: 'entering', elapsedMs: expect.any(Number) },
            },
        });
        if (receipt.state !== 'unavailable' || receipt.reason !== 'tap-admission') {
            throw new Error('Expected admission failure');
        }
        expect(receipt.independentEvidence?.sourceCreatePhase?.elapsedMs).toBeGreaterThanOrEqual(6000);
        expect(observe).not.toHaveBeenCalled();
    },
    20_000
);

it.skipIf(process.platform !== 'darwin').each([
    { success: 1, phase: 'returned-success' },
    { success: 0, phase: 'returned-error' },
])(
    'observes native $phase when both original reports are absent',
    async ({ success, phase }) => {
        const { result, observe } = fixture(
            `
        #include <signal.h>
        #include "desktopGrandBoulePhaseChannel.h"
        int main(void) {
            uint64_t origin = clock_gettime_nsec_np(CLOCK_MONOTONIC) / 1000000;
            phaseEntered();
            phaseReturned(${success});
            schedulePhaseSample(origin, PhaseDelayNs);
            for (;;) pause();
        }
    `,
            true
        );
        expect(await result).toMatchObject({
            startupFailure: 'timeout',
            startupTrace: [],
            independentEvidence: {
                sourceCreateEntry: 'unknown',
                sourceCreateReturn: 'unknown',
                sourceCreatePhase: { phase },
            },
        });
        expect(observe).not.toHaveBeenCalled();
    },
    20_000
);

it.each(['ready', 'held', 'kill'])(
    'preserves actual launcher lifecycle for %s',
    async (scenario) => {
        const real = await vi.importActual<typeof import('node:child_process')>('node:child_process');
        async function run(old: boolean) {
            const events: string[] = [];
            vi.mocked(spawn).mockImplementationOnce((command, args, options) => {
                if (!Array.isArray(options.stdio)) {
                    throw new TypeError('Expected stdio array');
                }
                expect(options.stdio).toEqual(['ignore', 'pipe', 'ignore', 'pipe', 'pipe']);
                const child = real.spawn(
                    command,
                    args,
                    old ? { ...options, stdio: options.stdio.slice(0, 4) } : options
                );
                child.once('exit', () => events.push('exit'));
                child.once('close', () => events.push('close'));
                const kill = child.kill.bind(child);
                child.kill = (signal) => {
                    events.push(String(signal));
                    return kill(signal);
                };
                return child;
            });
            const script =
                scenario === 'held'
                    ? `const { spawn } = require('node:child_process');
               spawn(process.execPath, ['-e', 'setTimeout(() => {}, 13000)'], { stdio: ['ignore', 'ignore', 'ignore', 'ignore', ${old ? "'ignore'" : '4'}] });
               process.exit(4);`
                    : `process.on('SIGTERM', () => { ${scenario === 'kill' ? '' : 'process.exit(0);'} });
               process.stdout.write('ready\\n'); setInterval(() => {}, 1000);`;
            const { result, observe } = fixture(script);
            observe.mockImplementation(async () => {
                events.push('ready');
            });
            const receipt = await result;
            vi.mocked(spawn).mockClear();
            return { events, receipt };
        }
        let expected = ['ready', 'SIGTERM', 'exit', 'close'];
        let expectedReceipt: Record<string, unknown> = { state: 'unavailable', reason: 'capture-files' };
        if (scenario === 'held') {
            expected = ['exit', 'close', 'SIGTERM'];
            expectedReceipt = {
                state: 'unavailable',
                reason: 'tap-admission',
                startupFailure: 'process-tap-creation',
                startupTrace: [],
            };
        } else if (scenario === 'kill') {
            expected = ['ready', 'SIGTERM', 'SIGKILL', 'exit', 'close'];
            expectedReceipt = { state: 'unavailable', reason: 'tap-exit' };
        }
        expect(await run(true)).toEqual({ events: expected, receipt: expectedReceipt });
        expect(await run(false)).toEqual({ events: expected, receipt: expectedReceipt });
    },
    30_000
);

it('retains a complete phase when the optional stream errors afterward', async () => {
    let injected = false;
    const real = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    vi.mocked(spawn).mockImplementationOnce((command, args, options) => {
        const child = real.spawn(command, args, options);
        const phase = child.stdio[4];
        phase?.once('data', () =>
            setImmediate(() => {
                injected = true;
                phase.emit('error', new Error('controlled read error'));
            })
        );
        return child;
    });
    const { result, observe } = fixture(`
        require('node:fs').writeSync(4, 'phase entering 6000\\n');
        process.on('SIGTERM', () => process.exit(0));
        setInterval(() => {}, 1000);
    `);
    expect(await result).toMatchObject({
        startupFailure: 'timeout',
        independentEvidence: { sourceCreatePhase: { phase: 'entering', elapsedMs: 6000 } },
    });
    expect(injected).toBe(true);
    expect(observe).not.toHaveBeenCalled();
    vi.mocked(spawn).mockClear();
}, 20_000);
