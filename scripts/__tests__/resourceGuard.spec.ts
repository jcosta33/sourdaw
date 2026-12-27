import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    acquireResourceLock,
    detectAuthorLane,
    emitGuardedResult,
    enterResourceSession,
    hasExplicitTarget,
    main,
    parseCliArgs,
    parseMemAvailableBytes,
    parsePsProcessCensus,
    pnpmScriptName,
    psSamplingArgs,
    psStartTimeEnvironment,
    readGuardFailureReceipt,
    reservationIsLive,
    resolveDefaultMaxRssBytes,
    resolveVitestBudgetBytes,
    runGuardedCommand,
    writeGuardFailureReceipt,
} from '../resourceGuard.ts';

import type { ProcessTreeHost } from '../resourceGuardProcessTree.ts';

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir !== undefined) {
            rmSync(dir, { recursive: true, force: true });
        }
    }
});

describe('resourceGuard CLI and budgets', () => {
    it('parses standard flags and command arguments', () => {
        const parsed = parseCliArgs([
            '--profile',
            'broad',
            '--max-rss-mib',
            '2048',
            '--timeout-ms',
            '30000',
            '--disk-reserve-mib',
            '1024',
            '--show-output',
            '--require-target',
            '--',
            'pnpm',
            'test:run',
            'scripts/__tests__/resourceGuard.spec.ts',
        ]);
        expect(parsed).toEqual({
            profile: 'broad',
            explicitProfile: true,
            maxRssBytes: 2048 * MIB,
            timeoutMs: 30_000,
            diskReserveBytes: 1024 * MIB,
            requireTarget: true,
            showOutput: true,
            recover: false,
            lintTargetReplacements: [],
            originalCwd: undefined,
            command: 'pnpm',
            args: ['test:run', 'scripts/__tests__/resourceGuard.spec.ts'],
        });
    });

    it('supports --recover without a trailing command and rejects invalid options', () => {
        expect(parseCliArgs(['--recover'])).toMatchObject({
            recover: true,
            command: '',
            args: [],
        });
        expect(() => parseCliArgs(['--unknown'])).toThrow('unknown option: --unknown');
        expect(() => parseCliArgs(['--profile', 'invalid', '--', 'echo'])).toThrow(
            '--profile requires focused, broad, or extended'
        );
        expect(() => parseCliArgs(['--max-rss-mib', '256', '--', 'echo'])).toThrow(
            '--max-rss-mib requires an integer of at least 512'
        );
        expect(() => parseCliArgs(['--timeout-ms', '500', '--', 'echo'])).toThrow(
            '--timeout-ms requires an integer of at least 1000'
        );
        expect(() => parseCliArgs(['--profile', 'focused'])).toThrow('missing command after --');
    });

    it('resolves pnpm script names, budgets, and explicit targets', () => {
        expect(pnpmScriptName('pnpm', ['test:run', 'foo.spec.ts'])).toBe('test:run');
        expect(pnpmScriptName('pnpm', ['run', 'typecheck:scripts'])).toBe('typecheck:scripts');
        expect(pnpmScriptName('node', ['scripts/foo.ts'])).toBeUndefined();

        expect(resolveDefaultMaxRssBytes({ profile: 'focused', command: 'echo', args: ['hi'] })).toBeGreaterThanOrEqual(
            512 * MIB
        );
        expect(resolveVitestBudgetBytes(['scripts/__tests__/resourceGuard.spec.ts'])).toBeGreaterThanOrEqual(512 * MIB);

        expect(hasExplicitTarget(['test:run', 'scripts/__tests__/resourceGuard.spec.ts'])).toBe(true);
        expect(hasExplicitTarget(['run', 'scripts'])).toBe(false);
    });
});

describe('resourceGuard host parsing helpers', () => {
    it('parses Linux /proc/meminfo MemAvailable', () => {
        expect(parseMemAvailableBytes('MemTotal:       16384000 kB\nMemAvailable:    8192000 kB\n')).toBe(
            8192000 * 1024
        );
        expect(parseMemAvailableBytes('MemTotal: 16384000 kB\n')).toBeUndefined();
    });

    it('pins LC_TIME to C while preserving LC_CTYPE from LC_ALL', () => {
        const env = psStartTimeEnvironment({ LC_ALL: 'pt_PT.UTF-8', PATH: '/usr/bin' });
        expect(env.LC_TIME).toBe('C');
        expect(env.LC_CTYPE).toBe('pt_PT.UTF-8');
        expect(env.LC_ALL).toBeUndefined();
    });

    it('builds platform-appropriate ps sampling args and parses census rows', () => {
        expect(psSamplingArgs('darwin', 'tok-1')[0]).toBe('eww');
        expect(psSamplingArgs('darwin', 'tok-1')[1]).toBe('-axo');
        expect(psSamplingArgs('linux', 'tok-1')[0]).toBe('eww');
        expect(psSamplingArgs('linux', 'tok-1')[1]).toBe('axo');
        expect(psSamplingArgs('linux', undefined)[0]).toBe('-axo');

        const rows = parsePsProcessCensus(
            '  101     1   101  2048 Mon Jan  1 00:00:00 2026 node script.js SOURDAW_PROCESS_SESSION=tok-1\n',
            'tok-1'
        );
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            pid: 101,
            parentPid: 1,
            processGroupId: 101,
            rssBytes: 2048 * 1024,
            sessionOwned: true,
        });
    });
});

describe('resourceGuard lock and dead-PID stale reservation reclamation (#9655)', () => {
    it('immediately reclaims a lock whose owner PID is dead', () => {
        const root = makeTempDir('rg-lock-stale-');
        const lockDir = join(root, 'sourdaw-validation.lock');
        mkdirSync(lockDir, { recursive: true });
        writeFileSync(
            join(lockDir, 'owner.json'),
            JSON.stringify({
                token: randomUUID(),
                pid: 999_999,
                cwd: root,
                command: 'stale-command',
                startedAt: new Date(Date.now() - 60_000).toISOString(),
                processStartedAt: 'Mon Jan  1 00:00:00 2020',
            }),
            'utf8'
        );

        const lock = acquireResourceLock({ root, command: 'fresh-command' });
        try {
            expect(existsSync(lock.path)).toBe(true);
        } finally {
            lock.release();
        }
        expect(existsSync(lock.path)).toBe(false);
    });

    it('immediately marks a reservation dead when owner and tracked processes are gone, ignoring orphanUntil (#9655)', () => {
        const deadHost: ProcessTreeHost = {
            platform: () => 'darwin',
            processTable: () => [],
            processStartedAt: () => undefined,
            processStartedAtInherited: () => undefined,
            kill: () => {
                const err = new Error('ESRCH') as NodeJS.ErrnoException;
                err.code = 'ESRCH';
                throw err;
            },
            terminateWindowsTree: () => undefined,
        };

        const staleReservation = {
            token: randomUUID(),
            pid: 999_999,
            cwd: '/tmp',
            command: 'dead-cmd',
            startedAt: new Date().toISOString(),
            processStartedAt: 'Mon Jan  1 00:00:00 2026',
            reservedRssBytes: 2 * GIB,
            processToken: randomUUID(),
            orphanUntil: Date.now() + 600_000,
        };

        expect(reservationIsLive(staleReservation, deadHost)).toBe(false);

        const blippedHost: ProcessTreeHost = {
            ...deadHost,
            processTable: () => undefined,
        };
        expect(reservationIsLive(staleReservation, blippedHost)).toBe(true);
        expect(reservationIsLive({ ...staleReservation, orphanUntil: Date.now() - 60_000 }, blippedHost)).toBe(true);

        const reusedPidHost: ProcessTreeHost = {
            ...deadHost,
            kill: () => true,
            processStartedAt: () => 'Tue Jan  2 00:00:00 2026',
            processStartedAtInherited: () => 'Tue Jan  2 00:00:00 2026',
        };
        expect(reservationIsLive(staleReservation, reusedPidHost)).toBe(false);
    });

    it('enforces headroom across concurrent sessions and admits once the first releases', async () => {
        const root = makeTempDir('rg-session-');
        const session1 = await enterResourceSession({
            root,
            command: 'first',
            requiredRssBytes: 2 * GIB,
            availableMemoryBytes: 5 * GIB,
            memoryReserveBytes: 2 * GIB,
            activeRssSampler: () => 0,
            waitIntervalMs: 25,
        });

        let markWaited: (() => void) | undefined;
        const waitedPromise = new Promise<void>((resolve) => {
            markWaited = resolve;
        });
        const secondPromise = enterResourceSession({
            root,
            command: 'second',
            requiredRssBytes: 2 * GIB,
            availableMemoryBytes: 5 * GIB,
            memoryReserveBytes: 2 * GIB,
            activeRssSampler: () => 0,
            waitIntervalMs: 25,
            onWait: () => {
                markWaited?.();
            },
        });

        await waitedPromise;

        session1.release();
        const session2 = await secondPromise;
        expect(session2.owned).toBe(true);
        session2.release();
    });
});

describe('resourceGuard command execution, pressure, timeout, and recovery', () => {
    it('runs a quick command, captures output, and cleans up storage', async () => {
        const root = makeTempDir('rg-run-ok-');
        const storageRoot = join(root, 'storage');
        const admissionRoot = join(root, 'admission');
        mkdirSync(admissionRoot, { recursive: true });

        const result = await runGuardedCommand({
            command: process.execPath,
            args: ['-e', 'console.log("hello-guard")'],
            profile: 'focused',
            admissionRoot,
            storageRoot,
            availableMemoryBytes: 16 * GIB,
            memoryReserveBytes: 1 * GIB,
            diskSampler: () => 50 * GIB,
        });

        expect(result.code).toBe(0);
        expect(result.reason).toBeUndefined();
        expect(result.output).toContain('hello-guard');
        expect(result.cleanupEvidence?.storage).toBe('removed');
    });

    it('refuses before start when memory or disk is below reserve', async () => {
        const root = makeTempDir('rg-refuse-');
        const admissionRoot = join(root, 'admission');
        const storageRoot = join(root, 'storage');
        mkdirSync(admissionRoot, { recursive: true });

        const lowDisk = await runGuardedCommand({
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
            profile: 'focused',
            admissionRoot,
            storageRoot,
            availableMemoryBytes: 16 * GIB,
            memoryReserveBytes: 1 * GIB,
            diskReserveBytes: 5 * GIB,
            diskSampler: () => 1 * GIB,
        });

        expect(lowDisk.reason).toBe('pressure');
        expect(lowDisk.refusedBeforeStart).toBe(true);
    });

    it('terminates a command that exceeds its timeout', async () => {
        const root = makeTempDir('rg-timeout-');
        const admissionRoot = join(root, 'admission');
        const storageRoot = join(root, 'storage');
        mkdirSync(admissionRoot, { recursive: true });

        const result = await runGuardedCommand({
            command: process.execPath,
            args: ['-e', 'setTimeout(() => {}, 30_000)'],
            profile: 'focused',
            timeoutMs: 300,
            sampleIntervalMs: 50,
            admissionRoot,
            storageRoot,
            availableMemoryBytes: 16 * GIB,
            memoryReserveBytes: 1 * GIB,
            diskSampler: () => 50 * GIB,
        });

        expect(result.reason).toBe('timeout');
        expect(result.cleanupEvidence?.process).toBe('exited');
        expect(result.cleanupEvidence?.storage).toBe('removed');
    });

    it('terminates a command that exceeds its RSS budget', async () => {
        const root = makeTempDir('rg-memory-');
        const admissionRoot = join(root, 'admission');
        const storageRoot = join(root, 'storage');
        mkdirSync(admissionRoot, { recursive: true });

        const result = await runGuardedCommand({
            command: process.execPath,
            args: ['-e', 'const a = Buffer.alloc(64 * 1024 * 1024, 1); setTimeout(() => console.log(a[0]), 10_000);'],
            profile: 'focused',
            maxRssBytes: 16 * MIB,
            timeoutMs: 10_000,
            sampleIntervalMs: 50,
            admissionRoot,
            storageRoot,
            availableMemoryBytes: 16 * GIB,
            memoryReserveBytes: 1 * GIB,
            diskSampler: () => 50 * GIB,
        });

        expect(result.reason).toBe('memory');
        expect(result.peakRssBytes).toBeGreaterThan(16 * MIB);
    });

    it('tolerates transient process-tree sampling blips and stops after 12 consecutive failures (#8700)', async () => {
        const root = makeTempDir('rg-blip-');
        const admissionRoot = join(root, 'admission');
        const storageRoot = join(root, 'storage');
        mkdirSync(admissionRoot, { recursive: true });

        const realStartedAt = (pid: number): string | undefined => {
            const out = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
                encoding: 'utf8',
                env: psStartTimeEnvironment(),
            });
            return out.status === 0 ? out.stdout.trim() || undefined : undefined;
        };
        let blipCalls = 0;
        const transientHost: ProcessTreeHost = {
            platform: () => process.platform,
            processTable: () => {
                blipCalls += 1;
                if (blipCalls >= 2 && blipCalls <= 4) {
                    return undefined;
                }
                return [
                    {
                        pid: process.pid,
                        parentPid: process.ppid,
                        processGroupId: process.pid,
                        rssBytes: 20 * MIB,
                        startedAt: 'now',
                        sessionOwned: false,
                        command: 'node',
                    },
                ];
            },
            processStartedAt: realStartedAt,
            processStartedAtInherited: realStartedAt,
            kill: (pid, signal) => process.kill(pid, signal),
            terminateWindowsTree: () => undefined,
        };

        const survived = await runGuardedCommand({
            command: process.execPath,
            args: ['-e', 'setTimeout(() => console.log("survived-blip"), 300)'],
            profile: 'focused',
            timeoutMs: 10_000,
            sampleIntervalMs: 40,
            admissionRoot,
            storageRoot,
            availableMemoryBytes: 16 * GIB,
            memoryReserveBytes: 1 * GIB,
            diskSampler: () => 50 * GIB,
            processHost: transientHost,
        });

        expect(survived.code).toBe(0);
        expect(survived.reason).toBeUndefined();
        expect(survived.output).toContain('survived-blip');
        expect(blipCalls).toBeGreaterThanOrEqual(4);

        let sustainedCalls = 0;
        const failingHost: ProcessTreeHost = {
            ...transientHost,
            processTable: () => {
                sustainedCalls += 1;
                if (sustainedCalls === 1) {
                    return [
                        {
                            pid: process.pid,
                            parentPid: process.ppid,
                            processGroupId: process.pid,
                            rssBytes: 20 * MIB,
                            startedAt: 'now',
                            sessionOwned: false,
                            command: 'node',
                        },
                    ];
                }
                return sustainedCalls <= 13 ? undefined : [];
            },
        };

        const stopped = await runGuardedCommand({
            command: process.execPath,
            args: ['-e', 'setTimeout(() => {}, 10_000)'],
            profile: 'focused',
            timeoutMs: 10_000,
            sampleIntervalMs: 25,
            admissionRoot,
            storageRoot,
            availableMemoryBytes: 16 * GIB,
            memoryReserveBytes: 1 * GIB,
            diskSampler: () => 50 * GIB,
            processHost: failingHost,
        });

        expect(stopped.reason).toBe('monitor');
        expect(sustainedCalls).toBeGreaterThanOrEqual(13);
    });

    it('handles guard:recover receipt lifecycle via main()', async () => {
        const primaryRoot = makeTempDir('rg-recover-');
        const worktreePath = join(primaryRoot, '.agents', 'worktrees', 'lane-a');
        mkdirSync(worktreePath, { recursive: true });
        const lane = {
            primaryRoot,
            laneName: 'lane-a',
            branch: 'feat/test',
            headSha: 'a'.repeat(40),
            worktreePath,
        };
        const logs: string[] = [];
        const errors: string[] = [];

        const noReceiptCode = await main(['--recover'], {
            cwd: worktreePath,
            detectLane: () => lane,
            assertModulesPreflight: () => undefined,
            log: (msg) => logs.push(msg),
            error: (msg) => errors.push(msg),
        });
        expect(noReceiptCode).toBe(0);
        expect(logs.some((msg) => msg.includes('no active guard-failure receipt'))).toBe(true);

        writeGuardFailureReceipt(primaryRoot, {
            version: 1,
            lane: lane.laneName,
            branch: lane.branch,
            headSha: lane.headSha,
            failedAt: new Date().toISOString(),
            reason: 'timeout',
            command: 'echo',
            args: ['ok'],
            cwd: worktreePath,
            profile: 'focused',
            peakRssBytes: 10 * MIB,
            maxRssBytes: 1 * GIB,
            durationMs: 100,
        });
        expect(readGuardFailureReceipt(primaryRoot, lane.laneName)).toBeDefined();

        const recoveredCode = await main(['--recover'], {
            cwd: worktreePath,
            detectLane: () => lane,
            assertModulesPreflight: () => undefined,
            runCommand: vi.fn(async () => ({
                code: 0,
                signal: null,
                output: 'ok',
                omittedBytes: 0,
                peakRssBytes: 10 * MIB,
                maxRssBytes: 1 * GIB,
                durationMs: 50,
            })),
            log: (msg) => logs.push(msg),
            error: (msg) => errors.push(msg),
        });
        expect(recoveredCode).toBe(0);
        expect(readGuardFailureReceipt(primaryRoot, lane.laneName)).toBeUndefined();
    });

    it('emits clean exit codes and returns undefined for non-git detectAuthorLane', () => {
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
            const code = emitGuardedResult('test', {
                code: 0,
                signal: null,
                output: '',
                omittedBytes: 0,
                peakRssBytes: 10 * MIB,
                maxRssBytes: 1 * GIB,
                durationMs: 100,
            });
            expect(code).toBe(0);
        } finally {
            logSpy.mockRestore();
        }

        const plainDir = makeTempDir('rg-non-git-');
        expect(detectAuthorLane(plainDir)).toBeUndefined();
    });

    it('retains numeric exit 143 termination diagnostics without inferring SIGTERM', async () => {
        const root = makeTempDir('rg-exit-143-');
        const admissionRoot = join(root, 'admission');
        const storageRoot = join(root, 'storage');
        mkdirSync(admissionRoot, { recursive: true });

        const result = await runGuardedCommand({
            command: process.execPath,
            args: ['-e', 'process.exit(143)'],
            profile: 'focused',
            admissionRoot,
            storageRoot,
            availableMemoryBytes: 16 * GIB,
            memoryReserveBytes: 1 * GIB,
            diskSampler: () => 50 * GIB,
        });

        expect(result.termination).toMatchObject({
            childCode: 143,
            childSignal: null,
            interruptedSignal: null,
            parentPid: process.pid,
        });
        expect(typeof result.termination?.childPid).toBe('number');
        expect(result.termination?.processGroup).toBeDefined();

        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            const exitCode = emitGuardedResult('test', result);
            expect(exitCode).toBe(1);
            const message = errorSpy.mock.calls.map(([value]) => String(value)).join('\n');
            expect(message).toContain('guard termination diagnostic:');
            expect(message).toContain(
                '"code":143,"signal":"none","reason":"none","childCode":143,"childSignal":"none","interruptedSignal":"none"'
            );
            expect(message).not.toContain('SIGTERM');
        } finally {
            errorSpy.mockRestore();
        }
    });

    it.skipIf(process.platform === 'win32')('retains external child signal termination diagnostics', async () => {
        const root = makeTempDir('rg-ext-sigterm-');
        const admissionRoot = join(root, 'admission');
        const storageRoot = join(root, 'storage');
        mkdirSync(admissionRoot, { recursive: true });

        const result = await runGuardedCommand({
            command: process.execPath,
            args: ['-e', 'process.kill(process.pid, "SIGTERM")'],
            profile: 'focused',
            admissionRoot,
            storageRoot,
            availableMemoryBytes: 16 * GIB,
            memoryReserveBytes: 1 * GIB,
            diskSampler: () => 50 * GIB,
        });

        expect(result.termination).toMatchObject({
            childCode: null,
            childSignal: 'SIGTERM',
            interruptedSignal: null,
        });

        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            const exitCode = emitGuardedResult('test', result);
            expect(exitCode).toBe(1);
            const message = errorSpy.mock.calls.map(([value]) => String(value)).join('\n');
            expect(message).toContain('guard termination diagnostic:');
            expect(message).toContain('"signal":"SIGTERM","reason":"none","childCode":"none","childSignal":"SIGTERM"');
        } finally {
            errorSpy.mockRestore();
        }
    });

    it('retains raw child termination details alongside reason on timeout', async () => {
        const root = makeTempDir('rg-timeout-diag-');
        const admissionRoot = join(root, 'admission');
        const storageRoot = join(root, 'storage');
        mkdirSync(admissionRoot, { recursive: true });

        const result = await runGuardedCommand({
            command: process.execPath,
            args: ['-e', 'setTimeout(() => {}, 30_000)'],
            profile: 'focused',
            timeoutMs: 300,
            sampleIntervalMs: 50,
            admissionRoot,
            storageRoot,
            availableMemoryBytes: 16 * GIB,
            memoryReserveBytes: 1 * GIB,
            diskSampler: () => 50 * GIB,
        });

        expect(result.reason).toBe('timeout');
        expect(result.termination).toMatchObject({
            interruptedSignal: null,
            parentPid: process.pid,
        });
        expect(typeof result.termination?.childPid).toBe('number');
        expect(result.termination?.processGroup).toBeDefined();
        expect(result.termination?.childCode !== null || result.termination.childSignal !== null).toBe(true);

        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            const exitCode = emitGuardedResult('test', result);
            expect(exitCode).toBe(1);
            const message = errorSpy.mock.calls.map(([value]) => String(value)).join('\n');
            expect(message).toContain('guard termination diagnostic:');
            expect(message).toContain('"reason":"timeout"');
            expect(message).toContain(`"signal":"${result.signal ?? 'none'}"`);
            expect(message).toContain(`"childSignal":"${result.termination?.childSignal ?? 'none'}"`);
        } finally {
            errorSpy.mockRestore();
        }
    });

    it('reports unavailable metadata when emitGuardedResult has no termination diagnostic', () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            const exitCode = emitGuardedResult('test', {
                code: 143,
                signal: 'SIGTERM',
                reason: 'timeout',
                output: '',
                omittedBytes: 0,
                peakRssBytes: 10 * MIB,
                maxRssBytes: 1 * GIB,
                durationMs: 100,
            });
            expect(exitCode).toBe(1);
            const message = errorSpy.mock.calls.map(([value]) => String(value)).join('\n');
            expect(message).toContain(
                'guard termination diagnostic: {"code":143,"signal":"SIGTERM","reason":"timeout","childCode":"unavailable","childSignal":"unavailable","interruptedSignal":"unavailable","parentPid":"unavailable","childPid":"unavailable","childStartedAt":"unavailable","processGroup":{"status":"unavailable"}}'
            );
        } finally {
            errorSpy.mockRestore();
        }
    });

    it('does not emit guard termination diagnostic on ordinary numeric exit 7', () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            const exitCode = emitGuardedResult('test', {
                code: 7,
                signal: null,
                reason: undefined,
                output: 'plain failure',
                omittedBytes: 0,
                peakRssBytes: 10 * MIB,
                maxRssBytes: 1 * GIB,
                durationMs: 100,
            });
            expect(exitCode).toBe(1);
            const message = errorSpy.mock.calls.map(([value]) => String(value)).join('\n');
            expect(message).not.toContain('guard termination diagnostic:');
        } finally {
            errorSpy.mockRestore();
        }
    });

    it('keeps guard signal distinct from direct child exit outcome when reason is signal', () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            const exitCode = emitGuardedResult('test', {
                code: 0,
                signal: 'SIGTERM',
                reason: 'signal',
                output: '',
                omittedBytes: 0,
                peakRssBytes: 10 * MIB,
                maxRssBytes: 1 * GIB,
                durationMs: 100,
                termination: {
                    childCode: 0,
                    childSignal: null,
                    interruptedSignal: 'SIGTERM',
                    parentPid: process.pid,
                    childPid: 4321,
                    processGroup: { status: 'unavailable' },
                },
            });
            expect(exitCode).toBe(143);
            const message = errorSpy.mock.calls.map(([value]) => String(value)).join('\n');
            expect(message).toContain(
                '"code":0,"signal":"SIGTERM","reason":"signal","childCode":0,"childSignal":"none","interruptedSignal":"SIGTERM"'
            );
        } finally {
            errorSpy.mockRestore();
        }
    });
});
