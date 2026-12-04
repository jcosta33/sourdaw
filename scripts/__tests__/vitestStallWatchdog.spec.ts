import { ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runZeroTestGuard, VITEST_STALL_TIMEOUT_MS } from '../runVitestZeroTestGuard.ts';
import { POST_KILL_WAIT_MS, stopVitestChild, type ChildStopHost } from '../vitestChildStop.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const GUARD_SESSION_ENV = 'SOURDAW_PROCESS_SESSION';

const passingJson = JSON.stringify({
    success: true,
    numTotalTests: 1,
    testResults: [{ name: 'a.spec.ts', status: 'passed', assertionResults: [{ status: 'passed', title: 't' }] }],
});
const zeroCollectedJson = JSON.stringify({
    success: true,
    numTotalTests: 0,
    testResults: [{ name: 'a.spec.ts', status: 'passed', assertionResults: [] }],
});

/** One fake Vitest whose behaviour is chosen by FAKE_MODE; it records its own and its grandchild's pid. */
const fakeSource = String.raw`
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.env.FAKE_ROOT;
// The spec removes the root when it ends; a fake that outlives it leaves by itself, so the spec
// never signals a pid it read back from a file.
setInterval(() => { if (!existsSync(root)) process.exit(0); }, 200).unref();
const progress = process.env.SOURDAW_VITEST_PROGRESS;
const mode = process.env.FAKE_MODE;
const output = process.argv.find((argument) => argument.startsWith('--outputFile='));
const jsonPath = output.slice('--outputFile='.length);
const write = (name, value) => writeFileSync(join(progress, name), JSON.stringify(value));
const forever = () => setInterval(() => {}, 1000);

writeFileSync(join(root, 'pid'), String(process.pid));
writeFileSync(join(root, 'token'), process.env.SOURDAW_PROCESS_SESSION ?? '');
if (process.env.FAKE_IGNORE_SIGTERM) process.on('SIGTERM', () => {});
if (process.env.FAKE_EXIT_ZERO_ON_SIGTERM) process.on('SIGTERM', () => process.exit(0));
if (process.env.FAKE_RECORD_SIGNAL) {
    for (const signal of ['SIGINT', 'SIGTERM']) {
        process.on(signal, () => {
            writeFileSync(join(root, 'received'), signal);
            process.exit(0);
        });
    }
}
if (process.env.FAKE_GRANDCHILD) {
    const recorder = "const { appendFileSync, existsSync } = require('node:fs'); const { dirname } = require('node:path'); for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGQUIT']) process.on(signal, () => appendFileSync(process.argv[1], signal)); setInterval(() => { if (!existsSync(dirname(process.argv[1]))) process.exit(0); }, 200)";
    const grandchild = spawn(process.execPath, ['-e', recorder, join(root, 'grandchild-signals')], { stdio: 'ignore' });
    writeFileSync(join(root, 'grandchild'), String(grandchild.pid));
}
if (mode === 'stall') {
    await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKE_BOOT_DELAY_MS ?? '0')));
    write('modules-in-flight.json', { event: 'modules-in-flight', modules: JSON.parse(process.env.FAKE_MODULES) });
    write('case-ready.json', { event: 'case-ready', detail: 'case X' });
    forever();
} else if (mode === 'steady') {
    let ticks = 0;
    const timer = setInterval(() => {
        write('case-ready.json', { event: 'case-ready', detail: 'case ' + ticks });
        if (++ticks === 10) {
            clearInterval(timer);
            writeFileSync(jsonPath, process.env.FAKE_JSON);
            process.exit(0);
        }
    }, 100);
} else if (mode === 'sleep') {
    forever();
} else if (mode === 'slow') {
    setTimeout(() => {
        writeFileSync(jsonPath, process.env.FAKE_JSON);
        process.exit(0);
    }, 800);
} else if (mode === 'streams') {
    const pause = () => new Promise((resolve) => setTimeout(resolve, 100));
    process.stdout.write('out-1\n');
    await pause();
    process.stderr.write('err-1\n');
    await pause();
    process.stdout.write('out-2\n');
    await pause();
    writeFileSync(jsonPath, process.env.FAKE_JSON);
    process.exit(0);
} else {
    writeFileSync(jsonPath, process.env.FAKE_JSON);
    process.exit(Number(process.env.FAKE_EXIT ?? '0'));
}
`;

const driverSource = (fakeBin: string) => `
import { runZeroTestGuard } from ${JSON.stringify(join(repoRoot, 'scripts/runVitestZeroTestGuard.ts'))};
process.exit(await runZeroTestGuard({
    vitestBin: ${JSON.stringify(fakeBin)},
    args: [],
    cwd: ${JSON.stringify(repoRoot)},
    stdio: process.env.DRIVER_DEFAULT_STDIO ? undefined : 'pipe',
    env: JSON.parse(process.env.DRIVER_ENV),
    killGraceMs: 300,
}));
`;

function alive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

/** Aborted by afterEach: a Vitest case timeout fails the case but stops no timer, so every wait ends here. */
let caseEnded = new AbortController();

/**
 * Waits for a real-process condition on the real clock. While run()'s fake is installed, vi.waitFor
 * and vi.waitUntil advance every installed fake clock (performance included) on each check, which
 * would age the watchdog's silence while the fake Vitest is still starting. This has no time budget
 * of its own: it ends when the condition holds or throws, or when its case ends and afterEach aborts
 * it, so no poll outlives its case.
 */
function untilReal(condition: () => boolean, intervalMs = 10): Promise<void> {
    const { signal } = caseEnded;
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(new Error('the case ended before this wait began'));
            return;
        }
        let timer: NodeJS.Timeout | undefined;
        const onAbort = (): void => {
            clearTimeout(timer);
            reject(new Error('the case ended while this wait was pending'));
        };
        const finish = (settle: () => void): void => {
            signal.removeEventListener('abort', onAbort);
            settle();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        const check = (): void => {
            try {
                if (condition()) {
                    finish(resolve);
                    return;
                }
            } catch (error) {
                finish(() => reject(error instanceof Error ? error : new Error(String(error))));
                return;
            }
            timer = setTimeout(check, intervalMs);
        };
        check();
    });
}

async function untilGone(pid: number): Promise<void> {
    await untilReal(() => !alive(pid));
}

function readPid(root: string, name: string): number {
    return Number(readFileSync(join(root, name), 'utf8'));
}

// A real stop lists the process table twice (each `ps` bounded at 5 s) around its grace and post-kill
// wait, so a case that drives one on a loaded machine needs more than Vitest's 5 s default.
describe('Vitest stall watchdog', { timeout: 30_000 }, () => {
    let root: string;
    let diagnostics: string;
    let bin: string;
    let errors: string[];

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'sourdaw-stall-'));
        diagnostics = join(root, 'journals');
        bin = join(root, 'vitest');
        writeFileSync(bin, `#!/usr/bin/env node\n${fakeSource}`, { mode: 0o755 });
        errors = [];
        caseEnded = new AbortController();
        vi.spyOn(console, 'error').mockImplementation((value: unknown) => {
            errors.push(String(value));
        });
    });

    afterEach(() => {
        caseEnded.abort();
        vi.restoreAllMocks();
        vi.useRealTimers();
        // The fakes leave on their own once their root is gone; no pid read back is signalled.
        rmSync(root, { recursive: true, force: true });
    });

    /**
     * The watchdog measures silence on performance.now, which is faked and frozen here: silence cannot
     * accumulate while the real fake-Vitest is still starting, so a slow machine never stops it early.
     * Real setInterval polling continues; a case that expects a stall advances the clock itself, and
     * waits for real processes only through untilReal, never vi.waitFor.
     */
    function run(
        env: Record<string, string>,
        extra: { stallTimeoutMs?: number; stopHost?: ChildStopHost } = {}
    ): Promise<number> {
        vi.useFakeTimers({ toFake: ['performance'] });
        return runZeroTestGuard({
            ...extra,
            vitestBin: bin,
            args: [],
            cwd: repoRoot,
            stdio: 'pipe',
            env: { FAKE_ROOT: root, SOURDAW_VITEST_DIAGNOSTICS_DIR: diagnostics, FAKE_JSON: passingJson, ...env },
            stallTimeoutMs: extra.stallTimeoutMs ?? 300,
            stallPollMs: 50,
            killGraceMs: 300,
        });
    }

    const stalled = { FAKE_MODE: 'stall', FAKE_MODULES: JSON.stringify(['/repo/a.spec.ts']) };

    function progressFile(name: string): string {
        return join(diagnostics, readdirSync(diagnostics)[0]!, name);
    }

    function readCaseWrite(): string | undefined {
        const [entry] = existsSync(diagnostics) ? readdirSync(diagnostics) : [];
        const file = entry === undefined ? undefined : join(diagnostics, entry, 'case-ready.json');
        return file !== undefined && existsSync(file) ? readFileSync(file, 'utf8') : undefined;
    }

    /** Waits for the child to write what the case asserts, then lets the clock reach the stall bound. */
    async function runStalled(
        env: Record<string, string>,
        extra: Parameters<typeof run>[1] = {},
        written: () => boolean = () => true
    ): Promise<number> {
        let ended = false;
        const running = run({ ...stalled, ...env }, extra).finally(() => {
            ended = true;
        });
        // A readiness wait that throws leaves the run unobserved, so its own rejection is not unhandled.
        running.catch(() => undefined);
        const journalFiles = ['modules-in-flight.json', 'case-ready.json'];
        const missingFiles = (): string[] =>
            journalFiles.filter(
                (name) =>
                    !(existsSync(diagnostics) && readdirSync(diagnostics).length > 0 && existsSync(progressFile(name)))
            );
        await untilReal(() => {
            const missing = missingFiles();
            if (missing.length === 0 && written()) {
                return true;
            }
            if (ended) {
                throw new Error(`the run ended before the journal held: ${missing.join(', ') || 'the awaited write'}`);
            }
            return false;
        });
        // A poll that sees a write restarts the silence, so advance until a later poll sees none.
        await untilReal(() => {
            vi.advanceTimersByTime(1_000);
            return ended;
        }, 20);
        return running;
    }

    it('fails a silent run, names the file and case, and removes the fake', async () => {
        const status = await runStalled({});

        expect(status).not.toBe(0);
        const text = errors.join('\n');
        expect(text).toContain('vitest stalled: no progress for');
        expect(text).toContain('/repo/a.spec.ts > case X');
        await untilGone(readPid(root, 'pid'));
    });

    it('lists a grandchild, reports it left running, and never signals it', async () => {
        const kill = vi.spyOn(process, 'kill');

        const status = await runStalled({ FAKE_GRANDCHILD: '1' }, {}, () => existsSync(join(root, 'grandchild')));

        expect(status).not.toBe(0);
        const grandchild = readPid(root, 'grandchild');
        const text = errors.join('\n');
        const before = text.indexOf(`${grandchild} ppid=`);
        const after = text.indexOf(`left running: ${grandchild} `);
        expect(before).toBeGreaterThanOrEqual(0);
        expect(after).toBeGreaterThan(before);
        expect(kill.mock.calls).toEqual([]);
        expect(existsSync(join(root, 'grandchild-signals'))).toBe(false);
        expect(alive(grandchild)).toBe(true);
        await untilGone(readPid(root, 'pid'));
    });

    it('prints the unavailable-listing line and still stops the child when the table cannot be read', async () => {
        const kill = vi.spyOn(process, 'kill');

        const status = await runStalled(
            {},
            {
                stopHost: { listProcesses: () => undefined, report: (line) => errors.push(line) },
            }
        );

        expect(status).not.toBe(0);
        expect(errors.join('\n')).toContain('process listing unavailable:');
        expect(kill.mock.calls).toEqual([]);
        await untilGone(readPid(root, 'pid'));
    });

    it('kills a run that ignores SIGTERM after the grace period', async () => {
        const status = await runStalled({ FAKE_IGNORE_SIGTERM: '1' });

        expect(status).not.toBe(0);
        await untilGone(readPid(root, 'pid'));
    });

    // The watchdog resets its silence on the first poll that sees no write, so this cannot observe a
    // watchdog decision during boot; it guards the harness, which must keep performance frozen until
    // the fake's first write exists.
    it('does not age the watchdog clock while the fake Vitest has not yet written, then names its case', async () => {
        await runStalled({ FAKE_BOOT_DELAY_MS: '600' });

        const text = errors.join('\n');
        expect(text).toContain('/repo/a.spec.ts > case X');
        expect(text).not.toContain('in unknown > unknown');
    });

    it('rejects at once, naming the missing journal files, when the run ends before it writes them', async () => {
        await expect(runStalled({ FAKE_MODE: 'exit' })).rejects.toThrow(
            /the run ended before the journal held: .*modules-in-flight\.json.*case-ready\.json/
        );
    });

    it('names the module still in flight, not the one that ended', async () => {
        await runStalled({ FAKE_MODULES: JSON.stringify(['/repo/b.spec.ts']) });

        const text = errors.join('\n');
        expect(text).toContain('/repo/b.spec.ts > case X');
        expect(text).not.toContain('vitest stalled: no progress for 0 s in /repo/a.spec.ts');
    });

    it('does not kill a run that keeps writing progress', async () => {
        const kill = vi.spyOn(process, 'kill');

        let ended = false;
        const running = run({ FAKE_MODE: 'steady' }, { stallTimeoutMs: 1_000 }).finally(() => {
            ended = true;
        });
        const clockReads = vi.spyOn(performance, 'now');
        // Each new write moves the frozen clock on by a fifth of the bound: the ten writes add up to
        // twice the bound, so a watchdog that ignored the journal would stall, while one that restarts
        // its silence on every write never sees more than a fifth of it. Only these explicit steps
        // advance the clock.
        let lastWrite: string | undefined;
        let readsAtFirstWrite: number | undefined;
        await untilReal(() => {
            const write = readCaseWrite();
            if (write !== undefined && write !== lastWrite) {
                lastWrite = write;
                readsAtFirstWrite ??= clockReads.mock.calls.length;
                vi.advanceTimersByTime(200);
            }
            return ended;
        });
        const status = await running;

        expect(status).toBe(0);
        // The watchdog kept polling after it saw the journal move, so the run did not pass unwatched.
        expect(clockReads.mock.calls.length).toBeGreaterThan(readsAtFirstWrite ?? Number.POSITIVE_INFINITY);
        expect(errors.join('\n')).not.toContain('vitest stalled');
        const signals = kill.mock.calls.filter(([, signal]) => signal !== undefined && signal !== 0);
        expect(signals).toEqual([]);
    });

    it('stops a stalled run through the child handle, never process.kill', async () => {
        const kill = vi.spyOn(process, 'kill');

        await run({ FAKE_MODE: 'steady' });
        await runStalled({});

        expect(kill.mock.calls).toEqual([]);
    });

    it('reports zero collected files, not a stall, for a run that exits fast without progress', async () => {
        const status = await run({ FAKE_MODE: 'exit', FAKE_JSON: zeroCollectedJson }, { stallTimeoutMs: 5_000 });

        expect(status).toBe(1);
        const text = errors.join('\n');
        expect(text).not.toContain('vitest stalled');
        expect(text).toContain('a.spec.ts');
    });

    it('keeps a failing exit status and a passing one', async () => {
        expect(await run({ FAKE_MODE: 'exit', FAKE_EXIT: '1' })).toBe(1);
        expect(await run({ FAKE_MODE: 'exit', FAKE_EXIT: '0' })).toBe(0);
    });

    it('passes the guard session token to Vitest and a grandchild', async () => {
        await run({ FAKE_MODE: 'exit', [GUARD_SESSION_ENV]: 'token-7666' });

        expect(readFileSync(join(root, 'token'), 'utf8')).toBe('token-7666');
    });

    it('still fails a stalled run whose fake exits 0 on SIGTERM', async () => {
        const status = await runStalled({ FAKE_EXIT_ZERO_ON_SIGTERM: '1' });

        expect(status).not.toBe(0);
        expect(errors.join('\n')).toContain('vitest stalled: no progress for');
    });

    it('prints no watchdog-disabled line for a healthy run', async () => {
        await run({ FAKE_MODE: 'exit' });

        expect(errors.join('\n')).not.toContain('watchdog disabled');
    });

    it('disables the watchdog with one line, and keeps the run result, when no journal can be created', async () => {
        const blocker = join(root, 'regular-file');
        writeFileSync(blocker, 'not a directory');

        const status = await run({ FAKE_MODE: 'exit', SOURDAW_VITEST_DIAGNOSTICS_DIR: join(blocker, 'journals') });

        expect(status).toBe(0);
        const text = errors.join('\n');
        expect(text.match(/watchdog disabled/g)).toHaveLength(1);
        expect(text).not.toContain('vitest stalled');
    });

    it('disables the watchdog once, without a kill, when the journal disappears during the run', async () => {
        const kill = vi.spyOn(process, 'kill');
        const running = run({ FAKE_MODE: 'slow' }, { stallTimeoutMs: 5_000 });
        await untilReal(() => existsSync(diagnostics) && readdirSync(diagnostics).length === 1);

        rmSync(join(diagnostics, readdirSync(diagnostics)[0]!), { recursive: true, force: true });

        expect(await running).toBe(0);
        const text = errors.join('\n');
        expect(text.match(/watchdog disabled/g)).toHaveLength(1);
        expect(kill.mock.calls.filter(([, signal]) => signal !== undefined && signal !== 0)).toEqual([]);
    });

    it('pins the production bound', () => {
        expect(VITEST_STALL_TIMEOUT_MS).toBe(600_000);
    });

    describe('with an injected child handle', () => {
        /** A handle whose kill is recorded and answered by `reaction`; it never reaches a real process. */
        class FakeChild extends ChildProcess {
            readonly signals: Array<{ signal: string; at: number }> = [];
            private readonly reaction: (signal: string, child: FakeChild) => void;

            constructor(reaction: (signal: string, child: FakeChild) => void) {
                super();
                this.reaction = reaction;
                Object.defineProperty(this, 'pid', { value: 2_147_000_000 });
            }

            override kill(signal: NodeJS.Signals | number = 'SIGTERM'): boolean {
                this.signals.push({ signal: String(signal), at: Date.now() });
                this.reaction(String(signal), this);
                return true;
            }

            exitBy(signal: NodeJS.Signals): void {
                Object.defineProperty(this, 'signalCode', { value: signal });
                this.emit('exit', null, signal);
            }

            alreadyExited(): void {
                Object.defineProperty(this, 'exitCode', { value: 0 });
            }
        }

        function runWith(child: FakeChild, stallTimeoutMs = 200): Promise<number> {
            return runZeroTestGuard({
                vitestBin: bin,
                args: [],
                cwd: repoRoot,
                stdio: 'pipe',
                env: { SOURDAW_VITEST_DIAGNOSTICS_DIR: diagnostics, FAKE_JSON: passingJson },
                stallTimeoutMs,
                stallPollMs: 50,
                killGraceMs: 200,
                spawnChild: () => child,
                stopHost: { listProcesses: () => undefined, report: (line) => errors.push(line) },
            });
        }

        const GRACE_MS = 200;

        /** Every timer and clock is fake, so each delay below is exact and no real time passes. */
        function runOnFakeClock(
            child: FakeChild,
            stallTimeoutMs = 200
        ): { settled: () => boolean; status: Promise<number> } {
            vi.useFakeTimers();
            let done = false;
            const status = runWith(child, stallTimeoutMs).then((value) => {
                done = true;
                return value;
            });
            return { settled: () => done, status };
        }

        async function advanceUntilSignal(child: FakeChild, signal: string): Promise<number> {
            for (let step = 0; step < 1_000; step += 1) {
                const sent = child.signals.find((entry) => entry.signal === signal);
                if (sent !== undefined) {
                    return sent.at;
                }
                await vi.advanceTimersByTimeAsync(1);
            }
            throw new Error(`${signal} was never sent`);
        }

        it('sends only SIGTERM to a child that exits on it, and fails with the stall message', async () => {
            const child = new FakeChild((signal, self) => {
                if (signal === 'SIGTERM') {
                    self.exitBy('SIGTERM');
                }
            });

            const { status } = runOnFakeClock(child);
            await vi.advanceTimersByTimeAsync(10_000);

            expect(await status).not.toBe(0);
            expect(child.signals.map((entry) => entry.signal)).toEqual(['SIGTERM']);
            expect(errors.join('\n')).toContain('vitest stalled: no progress for');
        });

        it('sends SIGKILL no earlier than the grace after SIGTERM to a child that ignores it', async () => {
            const child = new FakeChild((signal, self) => {
                if (signal === 'SIGKILL') {
                    self.exitBy('SIGKILL');
                }
            });

            const { status } = runOnFakeClock(child);
            const termAt = await advanceUntilSignal(child, 'SIGTERM');

            await vi.advanceTimersByTimeAsync(GRACE_MS - 1 - (Date.now() - termAt));
            expect(child.signals.map((entry) => entry.signal)).toEqual(['SIGTERM']);

            await vi.advanceTimersByTimeAsync(1);
            expect(child.signals.map((entry) => entry.signal)).toEqual(['SIGTERM', 'SIGKILL']);
            expect(child.signals[1]!.at - termAt).toBe(GRACE_MS);
            expect(await status).not.toBe(0);
        });

        it('returns non-zero once the post-kill wait has elapsed when the child never exits', async () => {
            const child = new FakeChild(() => undefined);

            const { settled, status } = runOnFakeClock(child);
            await advanceUntilSignal(child, 'SIGTERM');
            const killAt = await advanceUntilSignal(child, 'SIGKILL');

            await vi.advanceTimersByTimeAsync(POST_KILL_WAIT_MS - 1 - (Date.now() - killAt));
            expect(settled()).toBe(false);

            await vi.advanceTimersByTimeAsync(1);
            expect(await status).not.toBe(0);
            expect(child.signals.map((entry) => entry.signal)).toEqual(['SIGTERM', 'SIGKILL']);
        });

        it('does not read a wall-clock jump past the bound, as after a machine suspend, as a stall', async () => {
            const child = new FakeChild(() => undefined);
            const wallNow = Date.now();
            let suspendedMs = 0;
            vi.spyOn(Date, 'now').mockImplementation(() => wallNow + suspendedMs);

            vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });

            const running = runWith(child, 10_000);
            await vi.advanceTimersByTimeAsync(100);
            // The journal now holds a write the watchdog has seen, so its silence is measured from here.
            writeFileSync(join(diagnostics, readdirSync(diagnostics)[0]!, 'case-ready.json'), '{}');
            await vi.advanceTimersByTimeAsync(100);
            suspendedMs = 3_600_000;
            await vi.advanceTimersByTimeAsync(400);

            expect(child.signals).toEqual([]);
            expect(errors.join('\n')).not.toContain('vitest stalled');
            child.exitBy('SIGTERM');
            await running;
        });

        it('still stalls once the monotonic silence reaches the bound', async () => {
            const child = new FakeChild((signal, self) => {
                if (signal === 'SIGTERM') {
                    self.exitBy('SIGTERM');
                }
            });
            const { status } = runOnFakeClock(child, 200);
            const wallNow = Date.now();
            vi.spyOn(Date, 'now').mockImplementation(() => wallNow - 3_600_000);
            await vi.advanceTimersByTimeAsync(10_000);

            expect(await status).not.toBe(0);
            expect(child.signals.map((entry) => entry.signal)).toEqual(['SIGTERM']);
        });

        it('reports how many process table lines could not be parsed next to the descendants', async () => {
            const child = new FakeChild(() => undefined);
            child.alreadyExited();

            await stopVitestChild(child, 'SIGTERM', 200, {
                listProcesses: () => ({ rows: [], skipped: 3 }),
                report: (line) => errors.push(line),
            });

            expect(errors.join('\n')).toContain('(3 process table lines could not be parsed)');
        });

        it('says nothing about skipped lines when every line parsed', async () => {
            const child = new FakeChild(() => undefined);
            child.alreadyExited();

            await stopVitestChild(child, 'SIGTERM', 200, {
                listProcesses: () => ({ rows: [], skipped: 0 }),
                report: (line) => errors.push(line),
            });

            expect(errors.join('\n')).not.toContain('could not be parsed');
        });

        it('sends nothing to a child that already exited', async () => {
            const child = new FakeChild(() => undefined);
            child.alreadyExited();

            await stopVitestChild(child, 'SIGTERM', 200, { listProcesses: () => undefined, report: () => undefined });

            expect(child.signals).toEqual([]);
        });
    });

    describe('with the wrapper in its own process', () => {
        function startDriver(env: Record<string, string>, detached: boolean) {
            const driver = join(root, 'driver.mjs');
            writeFileSync(driver, driverSource(bin));
            const child = spawn(process.execPath, [driver], {
                detached,
                stdio: 'ignore',
                env: {
                    ...process.env,
                    DRIVER_ENV: JSON.stringify({
                        FAKE_ROOT: root,
                        SOURDAW_VITEST_DIAGNOSTICS_DIR: diagnostics,
                        FAKE_JSON: passingJson,
                        FAKE_MODE: 'sleep',
                        FAKE_GRANDCHILD: '1',
                        ...env,
                    }),
                },
            });
            const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
            return { child, exited };
        }

        async function waitForTree(): Promise<void> {
            await untilReal(() => existsSync(join(root, 'grandchild')));
        }

        it.each(['SIGTERM', 'SIGINT'] as const)(
            '%s to the wrapper stops the Vitest child, leaves its grandchild, and exits non-zero',
            async (signal) => {
                const { child, exited } = startDriver({}, false);
                await waitForTree();

                child.kill(signal);

                expect(await exited).not.toBe(0);
                await untilGone(readPid(root, 'pid'));
                expect(alive(readPid(root, 'grandchild'))).toBe(true);
            },
            30_000
        );

        it.each(['SIGTERM', 'SIGINT'] as const)(
            '%s to the wrapper reaches the Vitest child as the same signal',
            async (signal) => {
                const { child, exited } = startDriver({ FAKE_RECORD_SIGNAL: '1' }, false);
                await waitForTree();

                child.kill(signal);

                await exited;
                expect(readFileSync(join(root, 'received'), 'utf8')).toBe(signal);
            },
            30_000
        );

        it('passes Vitest stdout and stderr through untouched with the default stdio', async () => {
            const driver = join(root, 'driver.mjs');
            writeFileSync(driver, driverSource(bin));
            const child = spawn(process.execPath, [driver], {
                stdio: 'pipe',
                env: {
                    ...process.env,
                    DRIVER_DEFAULT_STDIO: '1',
                    DRIVER_ENV: JSON.stringify({
                        FAKE_ROOT: root,
                        SOURDAW_VITEST_DIAGNOSTICS_DIR: diagnostics,
                        FAKE_JSON: passingJson,
                        FAKE_MODE: 'streams',
                    }),
                },
            });
            let stdout = '';
            let stderr = '';
            child.stdout.on('data', (chunk: Buffer) => {
                stdout += chunk.toString();
            });
            child.stderr.on('data', (chunk: Buffer) => {
                stderr += chunk.toString();
            });
            const status = await new Promise<number | null>((resolve) => child.once('close', (code) => resolve(code)));

            expect(status).toBe(0);
            expect(stdout).toBe('out-1\nout-2\n');
            expect(stderr).toContain('err-1');
        }, 30_000);

        it('a group kill, the guard and CI stop path, removes the whole tree', async () => {
            const { child, exited } = startDriver({}, true);
            await waitForTree();

            process.kill(-child.pid!, 'SIGKILL');

            await exited;
            await untilGone(readPid(root, 'pid'));
            await untilGone(readPid(root, 'grandchild'));
        }, 30_000);
    });
});
