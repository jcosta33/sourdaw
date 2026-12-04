import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runZeroTestGuard, VITEST_STALL_TIMEOUT_MS } from '../runVitestZeroTestGuard.ts';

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
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.env.FAKE_ROOT;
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
if (process.env.FAKE_GRANDCHILD) {
    const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    writeFileSync(join(root, 'grandchild'), String(grandchild.pid));
}
if (mode === 'stall') {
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

async function untilGone(pid: number): Promise<void> {
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 10_000 });
}

function readPid(root: string, name: string): number {
    return Number(readFileSync(join(root, name), 'utf8'));
}

describe('Vitest stall watchdog', () => {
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
        vi.spyOn(console, 'error').mockImplementation((value: unknown) => {
            errors.push(String(value));
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        for (const name of ['pid', 'grandchild']) {
            if (existsSync(join(root, name)) && alive(readPid(root, name))) {
                process.kill(readPid(root, name), 'SIGKILL');
            }
        }
        rmSync(root, { recursive: true, force: true });
    });

    function run(env: Record<string, string>, extra: { stallTimeoutMs?: number } = {}): Promise<number> {
        return runZeroTestGuard({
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

    it('fails a silent run, names the file and case, and removes the fake', async () => {
        const status = await run(stalled);

        expect(status).not.toBe(0);
        const text = errors.join('\n');
        expect(text).toContain('vitest stalled: no progress for');
        expect(text).toContain('/repo/a.spec.ts > case X');
        await untilGone(readPid(root, 'pid'));
    });

    it('lists and removes a grandchild of the stalled run', async () => {
        const status = await run({ ...stalled, FAKE_GRANDCHILD: '1' });

        expect(status).not.toBe(0);
        const grandchild = readPid(root, 'grandchild');
        expect(errors.join('\n')).toContain(`"pid":${grandchild}`);
        await untilGone(grandchild);
        await untilGone(readPid(root, 'pid'));
    });

    it('kills a run that ignores SIGTERM after the grace period', async () => {
        const status = await run({ ...stalled, FAKE_IGNORE_SIGTERM: '1' });

        expect(status).not.toBe(0);
        await untilGone(readPid(root, 'pid'));
    });

    it('names the module still in flight, not the one that ended', async () => {
        await run({ ...stalled, FAKE_MODULES: JSON.stringify(['/repo/b.spec.ts']) });

        const text = errors.join('\n');
        expect(text).toContain('/repo/b.spec.ts > case X');
        expect(text).not.toContain('vitest stalled: no progress for 0 s in /repo/a.spec.ts');
    });

    it('does not kill a run that keeps writing progress', async () => {
        const kill = vi.spyOn(process, 'kill');

        const status = await run({ FAKE_MODE: 'steady' });

        expect(status).toBe(0);
        expect(errors.join('\n')).not.toContain('vitest stalled');
        const signals = kill.mock.calls.filter(([, signal]) => signal !== undefined && signal !== 0);
        expect(signals).toEqual([]);
    });

    it('never signals the wrapper own process group', async () => {
        const kill = vi.spyOn(process, 'kill');

        await run({ FAKE_MODE: 'steady' });
        await run(stalled);

        const targets = kill.mock.calls.map(([pid]) => pid);
        expect(targets.filter((pid) => pid <= 0 || pid === process.pid)).toEqual([]);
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
        const status = await run({ ...stalled, FAKE_EXIT_ZERO_ON_SIGTERM: '1' });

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
        await vi.waitFor(() => expect(readdirSync(diagnostics)).toHaveLength(1), { timeout: 10_000 });

        rmSync(join(diagnostics, readdirSync(diagnostics)[0]!), { recursive: true, force: true });

        expect(await running).toBe(0);
        const text = errors.join('\n');
        expect(text.match(/watchdog disabled/g)).toHaveLength(1);
        expect(kill.mock.calls.filter(([, signal]) => signal !== undefined && signal !== 0)).toEqual([]);
    });

    it('pins the production bound', () => {
        expect(VITEST_STALL_TIMEOUT_MS).toBe(600_000);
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
            await vi.waitFor(() => expect(existsSync(join(root, 'grandchild'))).toBe(true), { timeout: 10_000 });
        }

        it.each(['SIGTERM', 'SIGINT'] as const)(
            '%s to the wrapper removes the tree and exits non-zero',
            async (signal) => {
                const { child, exited } = startDriver({}, false);
                await waitForTree();

                child.kill(signal);

                expect(await exited).not.toBe(0);
                await untilGone(readPid(root, 'pid'));
                await untilGone(readPid(root, 'grandchild'));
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
