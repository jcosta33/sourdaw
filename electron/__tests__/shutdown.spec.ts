/**
 * The quit path (REQ-012, AC-024).
 *
 * AC-024 asks for a live quit during playback with a plugin editor open, which
 * needs a packaged app and a real plugin — not automatable in this packet. What
 * is automatable is the logic that decides the outcome, and that is what is
 * driven here through the seams `main.ts` wires to Electron: the cascade runs,
 * the deadline is armed, the force-quit fires at it, and `app.exit` is reached
 * exactly once on every path.
 *
 * The residue is recorded in the pull request rather than hidden behind these
 * assertions.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import {
    createQuitHandler,
    runBeforeQuitCascade,
    runShutdownWithDeadline,
    SHUTDOWN_DEADLINE_MS,
    spawnShutdownWatchdog,
    type ShutdownOutcome,
    type Watchdog,
    type WatchdogSpawner,
} from '../shutdown.js';

import type { Timers } from '../timers.js';

/** A clock that only moves when the test says so. */
const manualTimers = (): {
    timers: Timers;
    fire: () => void;
    armed: () => number;
    cancel: ReturnType<typeof vi.fn>;
} => {
    let pending: { callback: () => void; ms: number } | undefined;
    let armedCount = 0;
    const cancel = vi.fn(() => {
        pending = undefined;
    });
    return {
        cancel,
        armed: () => armedCount,
        fire: () => pending?.callback(),
        timers: {
            setTimer: (callback, ms) => {
                armedCount += 1;
                pending = { callback, ms };
                return {
                    cancel,
                };
            },
        },
    };
};

describe('the exit cascade under its deadline', () => {
    it('reports the cascade report when it completes', async () => {
        const { timers } = manualTimers();

        await expect(runShutdownWithDeadline({ shutdown: () => ({ closedEditors: ['a'] }), timers })).resolves.toEqual({
            status: 'completed',
            report: { closedEditors: ['a'] },
        });
    });

    it('awaits a cascade that returns a promise', async () => {
        const { timers } = manualTimers();

        await expect(
            runShutdownWithDeadline({ shutdown: async () => Promise.resolve('done'), timers })
        ).resolves.toEqual({ status: 'completed', report: 'done' });
    });

    it('force-quits at the deadline when the cascade never settles', async () => {
        // A third-party editor that refuses to die must not wedge quit: a
        // musician who cannot close the app will kill it instead, and that is
        // strictly worse than exiting past the deadline.
        const { timers, fire } = manualTimers();
        const outcome = runShutdownWithDeadline({ shutdown: () => new Promise(() => undefined), timers });

        fire();

        await expect(outcome).resolves.toEqual({ status: 'timed-out', deadlineMs: SHUTDOWN_DEADLINE_MS });
    });

    it('arms the deadline before the cascade, not after it', async () => {
        // Armed afterwards, the deadline would never bound the call it exists
        // to bound.
        const { timers, armed } = manualTimers();
        let armedDuringCascade = 0;

        await runShutdownWithDeadline({
            shutdown: () => {
                armedDuringCascade = armed();
                return undefined;
            },
            timers,
        });

        expect(armedDuringCascade).toBe(1);
    });

    it('arms the watchdog before shutdown() is called', async () => {
        const { timers } = manualTimers();
        let armedBeforeShutdown = false;
        let armedDeadlineMs: number | undefined;
        const disarm = vi.fn();
        const armWatchdog: WatchdogSpawner = vi.fn((deadlineMs: number): Watchdog => {
            armedDeadlineMs = deadlineMs;
            return { disarm };
        });

        await runShutdownWithDeadline({
            shutdown: () => {
                armedBeforeShutdown = armedDeadlineMs === 250;
                return undefined;
            },
            deadlineMs: 250,
            timers,
            armWatchdog,
        });

        expect(armedBeforeShutdown).toBe(true);
        expect(armWatchdog).toHaveBeenCalledWith(250);
    });

    it('disarms the watchdog when cascade completes successfully', async () => {
        const { timers, cancel } = manualTimers();
        const disarm = vi.fn();
        const armWatchdog: WatchdogSpawner = vi.fn(() => ({ disarm }));

        await expect(
            runShutdownWithDeadline({
                shutdown: () => 'done',
                timers,
                armWatchdog,
            })
        ).resolves.toEqual({ status: 'completed', report: 'done' });

        expect(cancel).toHaveBeenCalledTimes(1);
        expect(disarm).toHaveBeenCalledTimes(1);
    });

    it('disarms the watchdog when cascade throws', async () => {
        const { timers, cancel } = manualTimers();
        const disarm = vi.fn();
        const armWatchdog: WatchdogSpawner = vi.fn(() => ({ disarm }));

        await expect(
            runShutdownWithDeadline({
                shutdown: () => {
                    throw new Error('plugin editor crashed');
                },
                timers,
                armWatchdog,
            })
        ).resolves.toEqual({ status: 'failed', reason: 'plugin editor crashed' });

        expect(cancel).toHaveBeenCalledTimes(1);
        expect(disarm).toHaveBeenCalledTimes(1);
    });

    it('disarms the watchdog when timer deadline fires', async () => {
        const { timers, fire, cancel } = manualTimers();
        const disarm = vi.fn();
        const armWatchdog: WatchdogSpawner = vi.fn(() => ({ disarm }));

        const outcome = runShutdownWithDeadline({
            shutdown: () => new Promise(() => undefined),
            timers,
            armWatchdog,
        });

        expect(disarm).not.toHaveBeenCalled();
        fire();
        await expect(outcome).resolves.toEqual({ status: 'timed-out', deadlineMs: SHUTDOWN_DEADLINE_MS });

        expect(cancel).toHaveBeenCalledTimes(1);
        expect(disarm).toHaveBeenCalledTimes(1);
    });

    it('cleans up after a rejected cascade', async () => {
        const { timers, cancel } = manualTimers();
        const disarm = vi.fn();
        await expect(
            runShutdownWithDeadline({
                shutdown: () => Promise.reject(new Error('async failure')),
                timers,
                armWatchdog: () => ({ disarm }),
            })
        ).resolves.toEqual({ status: 'failed', reason: 'async failure' });
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(disarm).toHaveBeenCalledTimes(1);
    });

    it('resolves rather than rejecting when the cascade throws', async () => {
        // The caller's next act is to end the process, so a rejection here
        // would be an unhandled one on the way out. A failed teardown is also
        // not a reason to stay open.
        const { timers } = manualTimers();

        await expect(
            runShutdownWithDeadline({
                shutdown: () => {
                    throw new Error('a plugin editor refused');
                },
                timers,
            })
        ).resolves.toEqual({ status: 'failed', reason: 'a plugin editor refused' });
    });

    it('gives the cascade five seconds', () => {
        expect(SHUTDOWN_DEADLINE_MS).toBe(5_000);
    });
});

describe('spawnShutdownWatchdog', () => {
    it('disarms without throwing', () => {
        const watchdog = spawnShutdownWatchdog(10_000);
        expect(() => watchdog.disarm()).not.toThrow();
    });

    it('is idempotent when disarm is called multiple times', () => {
        const watchdog = spawnShutdownWatchdog(10_000);
        expect(() => {
            watchdog.disarm();
            watchdog.disarm();
        }).not.toThrow();
    });
});

describe('plugin command admission before the cascade', () => {
    it('refuses plugin IPC before native shutdown is invoked', async () => {
        // Pins the live before-quit body (`runBeforeQuitCascade`), not a
        // test-local stand-in: dropping refuse or calling it after shutdown
        // must fail this check.
        const order: string[] = [];
        const { timers } = manualTimers();

        await runBeforeQuitCascade({
            refusePluginCommands: () => {
                order.push('refuse');
            },
            host: {
                shutdown: () => {
                    order.push('shutdown');
                },
            },
            timers,
        });

        expect(order).toEqual(['refuse', 'shutdown']);
    });

    it('forwards armWatchdog to runShutdownWithDeadline', async () => {
        const { timers } = manualTimers();
        const disarm = vi.fn();
        const armWatchdog: WatchdogSpawner = vi.fn(() => ({ disarm }));

        await runBeforeQuitCascade({
            refusePluginCommands: () => undefined,
            host: { shutdown: () => 'done' },
            timers,
            armWatchdog,
        });

        expect(armWatchdog).toHaveBeenCalledTimes(1);
        expect(disarm).toHaveBeenCalledTimes(1);
    });
});

describe('quit cascade synchronous watchdog bound (issue #2096)', () => {
    const spawnIsolatedShutdownProcess = (
        shutdownBody: string,
        deadlineMs: number
    ): {
        readonly child: ChildProcess;
        readonly exitPromise: Promise<{
            code: number | null;
            signal: NodeJS.Signals | null;
            elapsedMs: number;
            stderr: string;
            stdout: string;
        }>;
    } => {
        const shutdownHref = pathToFileURL(join(import.meta.dirname, '../shutdown.ts')).href;
        const timersHref = pathToFileURL(join(import.meta.dirname, '../timers.ts')).href;
        const script = `
            const { writeSync } = await import('node:fs');
            const { runShutdownWithDeadline } = await import(${JSON.stringify(shutdownHref)});
            const { systemTimers } = await import(${JSON.stringify(timersHref)});
            await runShutdownWithDeadline({
                shutdown: () => { writeSync(1, 'entered\\n'); ${shutdownBody} },
                deadlineMs: ${deadlineMs},
                timers: systemTimers,
            });
            writeSync(1, 'completed\\n');
        `;
        const start = Date.now();
        const child = spawn(process.execPath, ['--import', 'tsx', '-e', script], {
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
            stdout += chunk;
        });
        let stderr = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk: string) => {
            stderr += chunk;
        });
        const exitPromise = new Promise<{
            code: number | null;
            signal: NodeJS.Signals | null;
            elapsedMs: number;
            stderr: string;
            stdout: string;
        }>((resolve, reject) => {
            let timedOut = false;
            let processError: Error | undefined;
            const timeoutTimer = setTimeout(() => {
                timedOut = true;
                child.kill('SIGKILL');
            }, 4_000);

            child.on('error', (error) => {
                processError = error;
            });
            child.on('close', (code, signal) => {
                clearTimeout(timeoutTimer);
                if (processError !== undefined) {
                    reject(new Error(`Shutdown child process error: ${processError.message}`));
                } else if (timedOut) {
                    reject(new Error(`Shutdown child exceeded parent safety fuse. Stderr: ${stderr}`));
                } else {
                    resolve({ code, signal, elapsedMs: Date.now() - start, stderr, stdout });
                }
            });
        });
        return { child, exitPromise };
    };

    it('bounds a synchronous main-thread hang by terminating the process within the deadline', async () => {
        const { exitPromise } = spawnIsolatedShutdownProcess('while (true) {}', 300);
        const { code, signal, elapsedMs, stderr, stdout } = await exitPromise;

        expect(stdout).toBe('entered\n');
        expect(stderr).toBe('');
        if (process.platform === 'win32') {
            expect({ code, signal }).toEqual({ code: 1, signal: null });
        } else {
            expect({ code, signal }).toEqual({ code: null, signal: 'SIGKILL' });
        }
        expect(elapsedMs).toBeLessThan(2_000);
    }, 10_000);

    // Natural exit does not distinguish unref from termination; the boundary spec checks delegation.
    it('exits cleanly with code 0 when shutdown completes normally in a subprocess', async () => {
        const { exitPromise } = spawnIsolatedShutdownProcess('return "ok";', 300);
        const { code, signal, stderr, stdout } = await exitPromise;

        expect(stderr).toBe('');
        expect(stdout).toBe('entered\ncompleted\n');
        expect(code).toBe(0);
        expect(signal).toBeNull();
    }, 10_000);
});

describe('the before-quit handler', () => {
    const completed: ShutdownOutcome = { status: 'completed', report: undefined };

    it('prevents the quit, runs the cascade, then exits', async () => {
        // Without the prevent, Electron ends the process mid-teardown, which is
        // the exact failure the cascade exists to avoid.
        const preventDefault = vi.fn();
        const exit = vi.fn();
        const run = vi.fn(async () => completed);
        const handler = createQuitHandler(run, { exit, report: () => undefined });

        handler({ preventDefault });
        await vi.waitFor(() => expect(exit).toHaveBeenCalled());

        expect(preventDefault).toHaveBeenCalledTimes(1);
        expect(exit).toHaveBeenCalledWith(0);
    });

    it('exits non-zero when the deadline decided the outcome', async () => {
        const exit = vi.fn();
        const handler = createQuitHandler(async () => ({ status: 'timed-out', deadlineMs: SHUTDOWN_DEADLINE_MS }), {
            exit,
            report: () => undefined,
        });

        handler({ preventDefault: () => undefined });
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    });

    it('runs the cascade once even though app.exit re-enters before-quit', async () => {
        // Without the guard the cascade re-enters from inside its own
        // completion and quit never reaches the exit.
        const exit = vi.fn();
        const run = vi.fn(async () => completed);
        const handler = createQuitHandler(run, { exit, report: () => undefined });

        handler({ preventDefault: () => undefined });
        handler({ preventDefault: () => undefined });
        await vi.waitFor(() => expect(exit).toHaveBeenCalled());
        handler({ preventDefault: () => undefined });

        expect(run).toHaveBeenCalledTimes(1);
        expect(exit).toHaveBeenCalledTimes(1);
    });

    it('prevents every repeated quit while close permission is pending', async () => {
        let resolvePermission: ((allowed: boolean) => void) | undefined;
        const canQuit = vi.fn(
            () =>
                new Promise<boolean>((resolve) => {
                    resolvePermission = resolve;
                })
        );
        const run = vi.fn(async () => completed);
        const handler = createQuitHandler(run, { canQuit, exit: () => undefined, report: () => undefined });
        const first = { preventDefault: vi.fn() };
        const second = { preventDefault: vi.fn() };

        handler(first);
        handler(second);
        resolvePermission?.(true);

        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
        expect(first.preventDefault).toHaveBeenCalledTimes(1);
        expect(second.preventDefault).toHaveBeenCalledTimes(1);
        expect(canQuit).toHaveBeenCalledTimes(1);
    });

    it('prevents every repeated quit while the shutdown cascade is pending', async () => {
        let finishRun: ((outcome: ShutdownOutcome) => void) | undefined;
        const run = vi.fn(
            () =>
                new Promise<ShutdownOutcome>((resolve) => {
                    finishRun = resolve;
                })
        );
        const handler = createQuitHandler(run, { exit: () => undefined, report: () => undefined });
        const first = { preventDefault: vi.fn() };
        const second = { preventDefault: vi.fn() };

        handler(first);
        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
        handler(second);
        finishRun?.(completed);

        await vi.waitFor(() => expect(second.preventDefault).toHaveBeenCalledTimes(1));
        expect(run).toHaveBeenCalledTimes(1);
    });

    it('waits for renderer quiescence before the native cascade and prevents repeated quit meanwhile', async () => {
        let releaseQuiesce: (() => void) | undefined;
        let rendererPresent = true;
        const beforeRun = vi.fn(
            () =>
                new Promise<'success'>((resolve) => {
                    releaseQuiesce = () => {
                        rendererPresent = false;
                        resolve('success');
                    };
                })
        );
        const run = vi.fn(async () => {
            expect(rendererPresent).toBe(false);
            return completed;
        });
        const handler = createQuitHandler(run, { beforeRun, exit: () => undefined, report: () => undefined });
        const first = { preventDefault: vi.fn() };
        const repeated = { preventDefault: vi.fn() };

        handler(first);
        await vi.waitFor(() => expect(beforeRun).toHaveBeenCalledTimes(1));
        handler(repeated);

        expect(run).not.toHaveBeenCalled();
        expect(repeated.preventDefault).toHaveBeenCalledTimes(1);

        releaseQuiesce?.();
        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    });

    it('force-quits when renderer quiescence never settles and never starts native shutdown while it is interactive', async () => {
        const { timers, fire } = manualTimers();
        const beforeRun = vi.fn(() => new Promise<'success'>(() => undefined));
        const run = vi.fn(async () => completed);
        const exit = vi.fn();
        const handler = createQuitHandler(run, { beforeRun, timers, exit, report: () => undefined });
        const first = { preventDefault: vi.fn() };
        const repeated = { preventDefault: vi.fn() };

        handler(first);
        await vi.waitFor(() => expect(beforeRun).toHaveBeenCalledTimes(1));
        handler(repeated);
        fire();

        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
        expect(run).not.toHaveBeenCalled();
        expect(first.preventDefault).toHaveBeenCalledTimes(1);
        expect(repeated.preventDefault).toHaveBeenCalledTimes(1);
    });

    it('forces the bounded quit outcome after an approved renderer quiesce timeout, but not after authority revocation', async () => {
        const run = vi.fn(async () => completed);
        const exit = vi.fn();
        const timedOut = createQuitHandler(run, {
            beforeRun: async () => 'timed-out',
            exit,
            report: () => undefined,
        });

        timedOut({ preventDefault: () => undefined });
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
        expect(run).not.toHaveBeenCalled();

        const revokedExit = vi.fn();
        const revoked = createQuitHandler(run, {
            beforeRun: async () => 'rejected',
            exit: revokedExit,
            report: () => undefined,
        });
        revoked({ preventDefault: () => undefined });
        await Promise.resolve();
        expect(revokedExit).not.toHaveBeenCalled();
    });

    it('bounds forced native shutdown after an approved renderer reports a terminal quarantined runtime', async () => {
        const { timers, fire } = manualTimers();
        const run = vi.fn(() => new Promise<ShutdownOutcome>(() => undefined));
        const exit = vi.fn();
        const handler = createQuitHandler(run, {
            beforeRun: async () => 'terminal',
            timers,
            exit,
            report: () => undefined,
        });

        handler({ preventDefault: () => undefined });

        await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
        fire();
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
        expect(run).toHaveBeenCalledOnce();
    });

    it('keeps the app open when delayed renderer quiescence loses close authority, then permits a fresh quit', async () => {
        const beforeRun = vi.fn().mockResolvedValueOnce('rejected').mockResolvedValueOnce('success');
        const run = vi.fn(async () => completed);
        const exit = vi.fn();
        const handler = createQuitHandler(run, { beforeRun, exit, report: () => undefined });

        handler({ preventDefault: () => undefined });
        await vi.waitFor(() => expect(beforeRun).toHaveBeenCalledTimes(1));
        await Promise.resolve();
        expect(run).not.toHaveBeenCalled();
        expect(exit).not.toHaveBeenCalled();

        handler({ preventDefault: () => undefined });
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
        expect(run).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['denies', async () => false],
        ['rejects', async () => Promise.reject(new Error('permission failed'))],
    ])('prevents quit and stays open when close permission %s', async (_case, canQuitImplementation) => {
        const run = vi.fn(async () => completed);
        const exit = vi.fn();
        const canQuit = vi.fn(canQuitImplementation);
        const handler = createQuitHandler(run, { canQuit, exit, report: () => undefined });
        const event = { preventDefault: vi.fn() };

        handler(event);
        await new Promise((resolve) => setTimeout(resolve, 0));
        const retry = { preventDefault: vi.fn() };
        handler(retry);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(event.preventDefault).toHaveBeenCalledTimes(1);
        expect(retry.preventDefault).toHaveBeenCalledTimes(1);
        expect(canQuit).toHaveBeenCalledTimes(2);
        expect(run).not.toHaveBeenCalled();
        expect(exit).not.toHaveBeenCalled();
    });

    it('reports every outcome the shell did not expect', async () => {
        const report = vi.fn();
        const handler = createQuitHandler(async () => ({ status: 'failed', reason: 'lock poisoned' }), {
            exit: () => undefined,
            report,
        });

        handler({ preventDefault: () => undefined });
        await vi.waitFor(() => expect(report).toHaveBeenCalledWith({ status: 'failed', reason: 'lock poisoned' }));
    });
});
