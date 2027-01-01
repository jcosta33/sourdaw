import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    clearGuardFailureReceiptIfUnchanged,
    parseGuardFailureReceipt,
    type GuardFailureReceipt,
} from '../guardFailureReceipt.ts';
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
    parseWindowsProcessCensus,
    pnpmScriptName,
    psSamplingArgs,
    psStartTimeEnvironment,
    readGuardFailureReceipt,
    reservationIsLive,
    reservationProcessTree,
    reservationRssBytes,
    resolveDefaultMaxRssBytes,
    resolveVitestBudgetBytes,
    runGuardedCommand,
    windowsProcessCensusArguments,
    windowsProcessStartedAtArguments,
    writeGuardFailureReceipt,
} from '../resourceGuard.ts';
import { compareStoredStart, parseCLocaleStartTime, rootTreeSignalAuthorized } from '../resourceGuardProcessStart.ts';
import {
    createProcessTreeState,
    isSameProcess,
    observeProcessIdentity,
    processTreeAlive,
    sampleProcessTree,
    terminateProcessTree,
    waitForProcessTreeExit,
    type ProcessTreeHost,
    type ProcessTreeObservation,
} from '../resourceGuardProcessTree.ts';
import { createGuardStorage } from '../resourceGuardStorage.ts';

vi.mock('node:fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs')>();
    return { ...actual, writeFileSync: vi.fn(actual.writeFileSync) };
});

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
    tempDirs.push(dir);
    return dir;
}

function lockOwnerToken(lockPath: string): string {
    const owner: unknown = JSON.parse(readFileSync(join(lockPath, 'owner.json'), 'utf8'));
    if (typeof owner !== 'object' || owner === null || !('token' in owner) || typeof owner.token !== 'string') {
        throw new Error('lock owner token is missing');
    }
    return owner.token;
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

    it.each([
        ['node', ['scripts/sharedE2eBuild.ts', 'build'], 5632],
        ['node', ['scripts/sharedE2eBuild.ts', 'prepare'], 4096],
        ['node', ['scripts/sharedE2eBuild.ts'], 4096],
        ['node', ['scripts/sharedE2eBuild.ts', 'build', '--extra'], 4096],
        ['node', ['other/sharedE2eBuild.ts', 'build'], 4096],
        ['node', ['/tmp/scripts/sharedE2eBuild.ts', 'build'], 4096],
        ['node', ['scripts/other.ts', 'build'], 4096],
        ['pnpm', ['test:e2e'], 8192],
        ['pnpm', ['test:e2e:browser-ai-webgpu-admission'], 5632],
    ] as const)('resolves the measured budget only for %s %j', (command, args, budgetMiB) => {
        expect(resolveDefaultMaxRssBytes({ profile: 'focused', command, args })).toBe(budgetMiB * MIB);
    });
});

describe('resourceGuard host parsing helpers', () => {
    it('parses Linux /proc/meminfo MemAvailable', () => {
        expect(parseMemAvailableBytes('MemTotal:       16384000 kB\nMemAvailable:    8192000 kB\n')).toBe(
            8192000 * 1024
        );
        expect(parseMemAvailableBytes('MemTotal: 16384000 kB\n')).toBeUndefined();
    });

    it('pins LC_TIME to C and TZ to UTC while preserving LC_CTYPE from LC_ALL', () => {
        const env = psStartTimeEnvironment({ LC_ALL: 'pt_PT.UTF-8', PATH: '/usr/bin' });
        expect(env.LC_TIME).toBe('C');
        expect(env.TZ).toBe('UTC');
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
            processStartedAt: '2026-01-01T00:00:00.000Z',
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
            processStartedAt: () => '2026-01-02T00:00:00.000Z',
            processStartedAtInherited: () => '2026-01-02T00:00:00.000Z',
        };
        expect(reservationIsLive(staleReservation, reusedPidHost)).toBe(false);

        // Legacy localized text is unknown, not proven reuse, against a readable canonical current start.
        const legacyStoredReservation = { ...staleReservation, processStartedAt: 'Mon Jan  1 00:00:00 2026' };
        expect(reservationIsLive(legacyStoredReservation, reusedPidHost)).toBe(true);
    });

    it("admits a second session without counting the first reservation's unused headroom", async () => {
        const root = makeTempDir('rg-session-');
        const session1 = await enterResourceSession({
            root,
            command: 'first',
            requiredRssBytes: 2 * GIB,
            availableMemoryBytes: 5 * GIB,
            memoryReserveBytes: 2 * GIB,
            waitIntervalMs: 25,
        });
        const session2 = await enterResourceSession({
            root,
            command: 'second',
            requiredRssBytes: 2 * GIB,
            availableMemoryBytes: 5 * GIB,
            memoryReserveBytes: 2 * GIB,
            waitIntervalMs: 25,
        });

        expect(session2.owned).toBe(true);
        session1.release();
        session2.release();
    });

    it('keeps a live validation lock with a legacy localized start busy after a locale change', () => {
        const root = makeTempDir('rg-legacy-locale-change-');
        const lockPath = join(root, 'sourdaw-validation.lock');
        try {
            mkdirSync(lockPath);
            writeFileSync(
                join(lockPath, 'owner.json'),
                JSON.stringify({
                    token: 'legacy-localized-owner',
                    pid: process.pid,
                    cwd: '/tmp',
                    command: 'old guard',
                    startedAt: '2020-01-01',
                    processStartedAt: 'So. 20 Dez. 13:47:40 2026',
                })
            );

            expect(() => acquireResourceLock({ root })).toThrow(/validation is busy/);
            expect(lockOwnerToken(lockPath)).toBe('legacy-localized-owner');
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it.skipIf(process.platform === 'win32')(
        'keeps a canonical live validation lock busy after a timezone and locale change',
        () => {
            const root = makeTempDir('rg-canonical-locale-change-');
            const lockPath = join(root, 'sourdaw-validation.lock');
            const previous = {
                TZ: process.env.TZ,
                LANG: process.env.LANG,
                LC_ALL: process.env.LC_ALL,
                LC_TIME: process.env.LC_TIME,
                LC_CTYPE: process.env.LC_CTYPE,
            };
            const restore = (name: keyof typeof previous) => {
                const value = previous[name];
                if (value === undefined) {
                    delete process.env[name];
                } else {
                    process.env[name] = value;
                }
            };
            try {
                process.env.TZ = 'Europe/Zurich';
                process.env.LANG = 'de_DE.UTF-8';
                delete process.env.LC_ALL;
                delete process.env.LC_TIME;
                delete process.env.LC_CTYPE;
                const lock = acquireResourceLock({ root });
                const storedOwner = readFileSync(join(lock.path, 'owner.json'), 'utf8');
                expect(storedOwner).toMatch(/"processStartedAt": "\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z"/);
                lock.release();

                process.env.TZ = 'UTC';
                process.env.LANG = 'fr_FR.UTF-8';
                process.env.LC_TIME = 'fr_FR.UTF-8';
                mkdirSync(lockPath);
                writeFileSync(join(lockPath, 'owner.json'), storedOwner);

                expect(() => acquireResourceLock({ root })).toThrow(/validation is busy/);
                expect(lockOwnerToken(lockPath)).toBe(lock.token);
            } finally {
                restore('TZ');
                restore('LANG');
                restore('LC_ALL');
                restore('LC_TIME');
                restore('LC_CTYPE');
                rmSync(root, { recursive: true, force: true });
            }
        }
    );
});

describe('resourceGuard command execution, pressure, timeout, and recovery', { timeout: 60_000 }, () => {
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
            if (out.status !== 0) {
                return undefined;
            }
            return parseCLocaleStartTime(out.stdout.trim());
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
        expect(survived.monitorStop).toBeUndefined();
        expect(Object.hasOwn(survived, 'monitorStop')).toBe(false);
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
        expect(stopped.monitorStop).toEqual({ source: 'runtime-process-tree', failureStreak: 12 });
        expect(sustainedCalls).toBeGreaterThanOrEqual(13);
    });

    it.each([
        { source: 'admission-disk', expected: { source: 'admission-disk' }, diskRange: [1, 1], minimumStorage: 0 },
        { source: 'runtime-disk', expected: { source: 'runtime-disk' }, diskRange: [2, 2], minimumStorage: 0 },
        {
            source: 'host-memory',
            expected: { source: 'host-memory', sharedHostFailureStreak: 3 },
            diskRange: [0, Infinity],
            minimumStorage: 5,
        },
        {
            source: 'interval-exception',
            expected: { source: 'interval-exception', sharedHostFailureStreak: 3 },
            diskRange: [0, Infinity],
            minimumStorage: 5,
        },
        {
            source: 'mixed-host-streak',
            expected: { source: 'interval-exception', sharedHostFailureStreak: 3 },
            diskRange: [0, Infinity],
            minimumStorage: 5,
        },
    ] as const)(
        'attributes the accepted $source monitor stop without changing its threshold',
        async ({ source, expected, diskRange, minimumStorage }) => {
            const root = makeTempDir('rg-monitor-attribution-');
            mkdirSync(join(root, 'admission'));
            let diskSamples = 0;
            let storageSamples = 0;
            const result = await runGuardedCommand({
                command: process.execPath,
                args: ['-e', 'setTimeout(() => {}, 10000)'],
                profile: 'focused',
                timeoutMs: 5000,
                sampleIntervalMs: 20,
                hostSampleIntervalMs: 0,
                admissionRoot: join(root, 'admission'),
                storageRoot: join(root, 'storage'),
                memoryReserveBytes: GIB,
                memorySampler: () => {
                    if (source === 'host-memory' && storageSamples >= 3) {
                        return undefined;
                    }
                    if (source === 'mixed-host-streak' && storageSamples === 4) {
                        return undefined;
                    }
                    return 32 * GIB;
                },
                diskSampler: () => {
                    diskSamples += 1;
                    if (source === 'admission-disk' || (source === 'runtime-disk' && diskSamples > 1)) {
                        return undefined;
                    }
                    return 50 * GIB;
                },
                storageFactory: (options) => {
                    const storage = createGuardStorage(options);
                    return {
                        ...storage,
                        recordProcesses: (child, tracked) => {
                            storageSamples += 1;
                            if (
                                (source === 'interval-exception' && storageSamples >= 3) ||
                                (source === 'mixed-host-streak' && (storageSamples === 3 || storageSamples === 5))
                            ) {
                                throw new Error('fixture-only private exception must not enter attribution');
                            }
                            storage.recordProcesses(child, tracked);
                        },
                    };
                },
            });

            expect(result.reason).toBe('monitor');
            expect(result.monitorStop).toEqual(expected);
            expect(diskSamples).toBeGreaterThanOrEqual(diskRange[0]);
            expect(diskSamples).toBeLessThanOrEqual(diskRange[1]);
            expect(storageSamples).toBeGreaterThanOrEqual(minimumStorage);
            expect(JSON.stringify(result.monitorStop)).not.toContain('private');
        }
    );

    it.each([
        { failures: 2, reason: undefined, monitorStop: undefined, code: 0, minimumWrites: 4 },
        {
            failures: 3,
            reason: 'monitor',
            monitorStop: { source: 'reservation-publication', failureStreak: 3 },
            code: null,
            minimumWrites: 4,
        },
    ] as const)(
        'handles $failures failed periodic reservation publications',
        async ({ failures, reason, monitorStop, code, minimumWrites }) => {
            const root = makeTempDir('rg-publication-attribution-');
            const admissionRoot = join(root, 'admission');
            mkdirSync(admissionRoot);
            const reservationPrefix = join(admissionRoot, 'sourdaw-validation.reservations') + sep;
            const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
            let stateWrites = 0;
            let rejectedWrites = 0;
            const write = vi.mocked(writeFileSync);
            write.mockImplementation((file, data, options) => {
                if (
                    typeof file === 'string' &&
                    file.startsWith(reservationPrefix) &&
                    file.endsWith('.json.candidate')
                ) {
                    stateWrites += 1;
                    if (stateWrites > 1 && rejectedWrites < failures) {
                        rejectedWrites += 1;
                        throw new Error('isolated periodic publication fixture');
                    }
                }
                actual.writeFileSync(file, data, options);
            });
            try {
                const result = await runGuardedCommand({
                    command: process.execPath,
                    args: ['-e', 'setTimeout(() => console.log("publication-progress"), 500)'],
                    profile: 'focused',
                    timeoutMs: 5000,
                    sampleIntervalMs: 20,
                    hostSampleIntervalMs: 0,
                    admissionRoot,
                    storageRoot: join(root, 'storage'),
                    availableMemoryBytes: 32 * GIB,
                    memoryReserveBytes: GIB,
                    diskSampler: () => 50 * GIB,
                });
                expect(rejectedWrites).toBe(failures);
                expect(stateWrites).toBeGreaterThanOrEqual(minimumWrites);
                expect(result.reason).toBe(reason);
                expect(result.monitorStop).toEqual(monitorStop);
                expect(result.code).toBe(code);
                expect(result.output.includes('publication-progress')).toBe(failures === 2);
                expect(result.cleanupEvidence?.process).toBe('exited');
                expect(result.cleanupEvidence?.storage).toBe('removed');
            } finally {
                write.mockImplementation(actual.writeFileSync);
            }
        }
    );

    it('attributes admission process-table unavailability before starting a child', async () => {
        const root = makeTempDir('rg-admission-monitor-');
        mkdirSync(join(root, 'admission'));
        const result = await runGuardedCommand({
            command: process.execPath,
            args: ['-e', 'throw new Error("must not start")'],
            profile: 'focused',
            admissionRoot: join(root, 'admission'),
            availableMemoryBytes: 32 * GIB,
            memoryReserveBytes: GIB,
            processHost: {
                platform: () => process.platform,
                processTable: () => undefined,
                processStartedAt: () => undefined,
                kill: () => {
                    throw new Error('must not signal');
                },
                terminateWindowsTree: () => {
                    throw new Error('must not signal');
                },
            },
        });
        expect(result.reason).toBe('monitor');
        expect(result.monitorStop).toEqual({ source: 'admission-process-table' });
        expect(result.cleanupEvidence?.process).toBe('not-started');
    });

    it.skipIf(process.platform === 'win32')(
        'preserves the first stop when a memory stop and disk monitor failure share a sample',
        async () => {
            const root = makeTempDir('rg-monitor-first-stop-');
            mkdirSync(join(root, 'admission'));
            let childPid: number | undefined;
            let diskSamples = 0;
            const result = await runGuardedCommand({
                command: process.execPath,
                args: ['-e', 'setTimeout(() => {}, 10000)'],
                profile: 'focused',
                maxRssBytes: 512 * MIB,
                admissionRoot: join(root, 'admission'),
                storageRoot: join(root, 'storage'),
                availableMemoryBytes: 32 * GIB,
                memoryReserveBytes: GIB,
                diskSampler: () => {
                    diskSamples += 1;
                    if (diskSamples === 1) {
                        return 50 * GIB;
                    }
                    return undefined;
                },
                storageFactory: (options) => {
                    const storage = createGuardStorage(options);
                    return {
                        ...storage,
                        recordProcesses: (child, tracked) => {
                            childPid ??= child?.pid;
                            storage.recordProcesses(child, tracked);
                        },
                    };
                },
                processHost: {
                    platform: () => process.platform,
                    processTable: () => {
                        if (childPid === undefined) {
                            return [];
                        }
                        return [
                            {
                                pid: childPid,
                                parentPid: process.pid,
                                processGroupId: childPid,
                                rssBytes: GIB,
                                sessionOwned: false,
                                command: 'node',
                            },
                        ];
                    },
                    processStartedAt: (pid) => {
                        const out = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
                            encoding: 'utf8',
                            env: psStartTimeEnvironment(),
                        });
                        return out.status === 0 ? parseCLocaleStartTime(out.stdout.trim()) : undefined;
                    },
                    kill: (pid, signal) => process.kill(pid, signal),
                    terminateWindowsTree: () => undefined,
                },
            });
            expect(result.reason).toBe('memory');
            expect(result.monitorStop).toBeUndefined();
            expect(diskSamples).toBeGreaterThanOrEqual(2);
        }
    );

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

    it('keeps original monitor attribution across failed recovery and relevant-head refresh', async () => {
        const primaryRoot = makeTempDir('rg-monitor-receipt-');
        const worktreePath = join(primaryRoot, '.agents', 'worktrees', 'lane-a');
        mkdirSync(worktreePath, { recursive: true });
        const lane = { primaryRoot, worktreePath, laneName: 'lane-a', branch: 'fix/test', headSha: 'a'.repeat(40) };
        const failed: Awaited<ReturnType<typeof runGuardedCommand>> = {
            code: null,
            signal: 'SIGTERM',
            reason: 'monitor',
            output: '',
            omittedBytes: 0,
            peakRssBytes: MIB,
            maxRssBytes: GIB,
            durationMs: 1,
            monitorStop: { source: 'runtime-process-tree', failureStreak: 12 },
        };
        const options = {
            cwd: worktreePath,
            detectLane: () => lane,
            assertModulesPreflight: () => undefined,
            runCommand: async () => failed,
            log: () => undefined,
            error: () => undefined,
        };
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            expect(await main(['--', 'node', 'fixture.ts'], options)).toBe(1);
            const first = readGuardFailureReceipt(primaryRoot, lane.laneName);
            expect(first?.monitorStop).toEqual(failed.monitorStop);
            expect(first?.originalMonitorStop).toEqual(failed.monitorStop);

            failed.monitorStop = { source: 'host-memory', sharedHostFailureStreak: 3 };
            expect(await main(['--recover'], options)).toBe(1);
            const recovered = readGuardFailureReceipt(primaryRoot, lane.laneName);
            expect(recovered?.monitorStop).toEqual(failed.monitorStop);
            expect(recovered?.originalMonitorStop).toEqual(first?.originalMonitorStop);
            expect(recovered?.original).toEqual(first?.original);

            lane.headSha = 'b'.repeat(40);
            failed.reason = 'timeout';
            delete failed.monitorStop;
            expect(await main(['--', 'node', 'fixture.ts'], options)).toBe(1);
            const refreshed = readGuardFailureReceipt(primaryRoot, lane.laneName);
            expect(refreshed?.monitorStop).toBeUndefined();
            expect(refreshed?.originalMonitorStop).toEqual(first?.originalMonitorStop);
            expect(refreshed?.original).toEqual(first?.original);

            if (refreshed === undefined) {
                throw new Error('receipt missing');
            }
            delete refreshed.original;
            delete refreshed.originalMonitorStop;
            writeGuardFailureReceipt(primaryRoot, refreshed);
            failed.reason = 'monitor';
            failed.monitorStop = { source: 'runtime-disk' };
            expect(await main(['--recover'], options)).toBe(1);
            const legacy = readGuardFailureReceipt(primaryRoot, lane.laneName);
            expect(legacy?.monitorStop).toEqual(failed.monitorStop);
            expect(legacy?.originalMonitorStop).toBeUndefined();
            expect(legacy?.original).toBeUndefined();
        } finally {
            errorSpy.mockRestore();
        }
    });

    it('projects only closed monitor attribution and binds it to exact receipt equality', () => {
        const primaryRoot = makeTempDir('rg-monitor-projection-');
        const receipt: GuardFailureReceipt = {
            version: 1,
            lane: 'lane-a',
            branch: 'fix/test',
            headSha: 'a'.repeat(40),
            failedAt: '2026-12-28T00:00:00.000Z',
            reason: 'monitor',
            command: 'node',
            args: ['fixture.ts'],
            profile: 'focused',
            peakRssBytes: MIB,
            maxRssBytes: GIB,
            durationMs: 1,
            original: {
                reason: 'monitor',
                phase: 'unavailable',
                run: null,
                process: 'unknown',
                storage: 'unavailable',
            },
            monitorStop: { source: 'host-memory', sharedHostFailureStreak: 3 },
            originalMonitorStop: { source: 'runtime-process-tree', failureStreak: 12 },
        };
        expect(parseGuardFailureReceipt(JSON.stringify(receipt))).toEqual(receipt);
        for (const invalid of [
            null,
            [],
            'monitor',
            { source: 'unknown' },
            { source: 'runtime-process-tree', failureStreak: 0 },
            { source: 'reservation-publication', failureStreak: 256 },
            { source: 'host-memory', sharedHostFailureStreak: 3, message: '/private/path' },
            { source: 'admission-disk', failureStreak: 1 },
        ]) {
            const projected = parseGuardFailureReceipt(
                JSON.stringify({ ...receipt, monitorStop: invalid, originalMonitorStop: invalid })
            );
            expect(projected.monitorStop).toBeUndefined();
            expect(projected.originalMonitorStop).toBeUndefined();
            expect(projected.original).toEqual(receipt.original);
        }
        const nonMonitor = parseGuardFailureReceipt(
            JSON.stringify({ ...receipt, reason: 'timeout', original: undefined })
        );
        expect(nonMonitor.monitorStop).toBeUndefined();
        expect(nonMonitor.originalMonitorStop).toBeUndefined();

        const historical = { ...receipt, monitorStop: { source: 'runtime-process-tree', failureStreak: 11 } };
        expect(parseGuardFailureReceipt(JSON.stringify(historical)).monitorStop).toEqual(historical.monitorStop);

        writeGuardFailureReceipt(primaryRoot, receipt);
        for (const expected of [
            { ...receipt, monitorStop: { source: 'runtime-disk' } as const },
            { ...receipt, originalMonitorStop: { source: 'admission-disk' } as const },
        ]) {
            expect(clearGuardFailureReceiptIfUnchanged(primaryRoot, receipt.lane, expected).status).toBe('mismatch');
            expect(readGuardFailureReceipt(primaryRoot, receipt.lane)).toEqual(receipt);
        }
        expect(clearGuardFailureReceiptIfUnchanged(primaryRoot, receipt.lane, receipt).status).toBe('cleared');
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

describe('process table sampling', () => {
    const psColumns = 'pid=,ppid=,pgid=,rss=,lstart=,command=';

    it.each([
        ['darwin session', 'darwin', 'session-token', ['eww', '-axo', psColumns]],
        ['non-darwin session', 'linux', 'session-token', ['eww', 'axo', psColumns]],
        ['sessionless', 'linux', undefined, ['-axo', psColumns]],
    ] as const)('pins the %s ps args', (_label, hostPlatform, sessionToken, expected) => {
        expect(psSamplingArgs(hostPlatform, sessionToken)).toEqual(expected);
    });

    it('separates darwin sessions from other platforms by only the second dash', () => {
        // Unifying the two session forms either way breaks one platform's `ps`, so they
        // must stay distinct in exactly that argument.
        const darwin = psSamplingArgs('darwin', 'session-token');
        const linux = psSamplingArgs('linux', 'session-token');
        expect(darwin).toEqual([linux[0], `-${linux[1]}`, ...linux.slice(2)]);
    });

    it('pins the ps time locale and timezone while preserving the character set', () => {
        expect(
            psStartTimeEnvironment({
                PATH: '/usr/bin:/bin',
                LANG: 'de_DE.UTF-8',
                LC_TIME: 'de_DE.UTF-8',
                TZ: 'Europe/Zurich',
            })
        ).toEqual({
            PATH: '/usr/bin:/bin',
            LANG: 'de_DE.UTF-8',
            LC_TIME: 'C',
            TZ: 'UTC',
        });

        expect(
            psStartTimeEnvironment({
                PATH: '/usr/bin:/bin',
                LANG: 'fr_FR.UTF-8',
                LC_ALL: 'de_DE.UTF-8',
                LC_CTYPE: 'ja_JP.UTF-8',
                LC_TIME: 'ru_RU.UTF-8',
                TZ: 'America/Los_Angeles',
            })
        ).toEqual({
            PATH: '/usr/bin:/bin',
            LANG: 'fr_FR.UTF-8',
            LC_CTYPE: 'de_DE.UTF-8',
            LC_TIME: 'C',
            TZ: 'UTC',
        });
    });

    it('parses the fixed-width C-locale start from each ps census row', () => {
        const output = [
            '    1     0     1  22080 Thu Dec 17 23:34:00 2026     /sbin/launchd',
            '  400   100   400     64 Mon Nov  9 10:00:00 2026     SOURDAW_PROCESS_SESSION=session-token node child.mjs --flag 42',
            '  401   100   400     32 Fri Dec 18 00:01:02 2026     node 世界.mjs --flag 42',
        ].join('\n');

        expect(parsePsProcessCensus(output, 'session-token')).toEqual([
            {
                pid: 1,
                parentPid: 0,
                processGroupId: 1,
                rssBytes: 22080 * 1024,
                startedAt: '2026-12-17T23:34:00.000Z',
                sessionOwned: false,
                command: '/sbin/launchd',
            },
            {
                pid: 400,
                parentPid: 100,
                processGroupId: 400,
                rssBytes: 64 * 1024,
                startedAt: '2026-11-09T10:00:00.000Z',
                sessionOwned: true,
                command: 'SOURDAW_PROCESS_SESSION=session-token node child.mjs --flag 42',
            },
            {
                pid: 401,
                parentPid: 100,
                processGroupId: 400,
                rssBytes: 32 * 1024,
                startedAt: '2026-12-18T00:01:02.000Z',
                sessionOwned: false,
                command: 'node 世界.mjs --flag 42',
            },
        ]);
    });

    it.skipIf(process.platform === 'win32')(
        'reads the same canonical UTC start from the census and per-PID C-locale ps under the ps environment',
        () => {
            const env = psStartTimeEnvironment();
            const census = spawnSync('ps', psSamplingArgs(process.platform, undefined), { encoding: 'utf8', env });
            const ownRow = parsePsProcessCensus(census.stdout).find((candidate) => candidate.pid === process.pid);
            const perPid = spawnSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], { encoding: 'utf8', env });

            expect(census.status).toBe(0);
            expect(perPid.stdout.trim()).toMatch(/^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/);
            expect(ownRow?.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/);
            expect(ownRow?.startedAt).toBe(parseCLocaleStartTime(perPid.stdout.trim()));
        }
    );

    it('skips ps census rows whose start is not a valid C-locale calendar timestamp', () => {
        const output = [
            '  400   100   400     64 Mon Nov  9 10:00:00 2026     node valid.mjs',
            '  401   100   400     32 Mon Feb 30 10:00:00 2026     node invalid-day.mjs',
            '  402   100   400     32 2026-11-09T10:00:00.000Z     node non-locale.mjs',
            '  403   100   400     32 Mon Nov  9 25:00:00 2026     node invalid-hour.mjs',
        ].join('\n');

        expect(parsePsProcessCensus(output).map((row) => row.pid)).toEqual([400]);
    });

    it('compares canonical start instants at microsecond resolution across explicit offsets', () => {
        const host = (startedAt: string | undefined) => ({
            kill: () => true as const,
            processStartedAt: () => startedAt,
        });
        expect(
            observeProcessIdentity(200, '2026-11-09T10:00:00.1234560Z', host('2026-11-09T10:00:00.1234567Z')).state
        ).toBe('matching');
        expect(
            observeProcessIdentity(200, '2026-11-09T10:00:00.123456Z', host('2026-11-09T10:00:00.1234560Z')).state
        ).toBe('matching');
        expect(
            observeProcessIdentity(200, '2026-11-09T10:00:00.000Z', host('2026-11-09T11:00:00.000+01:00')).state
        ).toBe('matching');
        expect(
            observeProcessIdentity(200, '2026-11-09T10:00:00.000Z', host('2026-11-09T05:00:00.000-05:00')).state
        ).toBe('matching');
        expect(observeProcessIdentity(200, '2026-11-09T10:00:00.001Z', host('2026-11-09T10:00:00.999Z')).state).toBe(
            'reused'
        );
        expect(
            observeProcessIdentity(200, '2026-11-09T10:00:00.1000000Z', host('2026-11-09T10:00:00.9000000Z')).state
        ).toBe('reused');
        expect(
            observeProcessIdentity(200, '2026-11-09T10:00:00.000Z', host('2026-11-09T10:00:01.0000000Z')).state
        ).toBe('reused');
        expect(observeProcessIdentity(200, '2026-11-09T10:00:00.000Z', host(undefined)).state).toBe('unknown');
    });

    const windowsCensus = [
        {
            ProcessId: 100,
            ParentProcessId: 1,
            WorkingSetSize: 4096,
            StartedAt: '2026-11-09T10:00:00.123456Z',
        },
        {
            ProcessId: 400,
            ParentProcessId: 100,
            WorkingSetSize: 64,
            StartedAt: '2026-11-10T11:00:00.0000000+01:00',
        },
    ];
    const mappedWindowsCensus = [
        {
            pid: 100,
            parentPid: 1,
            processGroupId: 100,
            rssBytes: 4096,
            startedAt: '2026-11-09T10:00:00.123456Z',
            sessionOwned: false,
            command: '',
        },
        {
            pid: 400,
            parentPid: 100,
            processGroupId: 400,
            rssBytes: 64,
            startedAt: '2026-11-10T11:00:00.0000000+01:00',
            sessionOwned: false,
            command: '',
        },
    ];

    it('maps a Windows census array to each same-query start instant', () => {
        expect(parseWindowsProcessCensus(JSON.stringify(windowsCensus))).toEqual(mappedWindowsCensus);
    });

    it('maps a single Windows census object like an array entry', () => {
        expect(parseWindowsProcessCensus(JSON.stringify(windowsCensus[0]))).toEqual([mappedWindowsCensus[0]]);
    });

    it('skips the System Idle Process row without a start while mapping valid Windows census rows', () => {
        const rows = [{ ProcessId: 0, ParentProcessId: 0, WorkingSetSize: 0, StartedAt: null }, ...windowsCensus];
        expect(parseWindowsProcessCensus(JSON.stringify(rows))).toEqual(mappedWindowsCensus);
    });

    it('builds the Windows census query with the same-row start projection and idle-process filter', () => {
        const args = windowsProcessCensusArguments();
        expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
        const command = args[3] ?? '';
        expect(command).toContain('Get-CimInstance Win32_Process');
        expect(command).toMatch(/ProcessId\s*<>\s*0/);
        expect(command).toContain(
            "Select-Object ProcessId,ParentProcessId,WorkingSetSize,@{Name='StartedAt';Expression={$_.CreationDate.ToUniversalTime().ToString('O',[System.Globalization.CultureInfo]::InvariantCulture)}}"
        );
    });

    it('builds the Windows per-PID start query from the same CreationDate source', () => {
        const args = windowsProcessStartedAtArguments(1234);
        expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
        const command = args[3] ?? '';
        expect(command).toContain('Get-CimInstance Win32_Process');
        expect(command).toContain('ProcessId = 1234');
        expect(command).toContain(
            "CreationDate.ToUniversalTime().ToString('O',[System.Globalization.CultureInfo]::InvariantCulture)"
        );
        expect(command).not.toContain('Get-Process');
    });

    it.each([
        ['missing', { ProcessId: 400, ParentProcessId: 100, WorkingSetSize: 64 }],
        ['empty', { ProcessId: 400, ParentProcessId: 100, WorkingSetSize: 64, StartedAt: '' }],
        [
            'localized',
            { ProcessId: 400, ParentProcessId: 100, WorkingSetSize: 64, StartedAt: 'Mon Nov  9 10:00:00 2026' },
        ],
        ['offsetless', { ProcessId: 400, ParentProcessId: 100, WorkingSetSize: 64, StartedAt: '2026-11-09T10:00:00' }],
        ['impossible', { ProcessId: 400, ParentProcessId: 100, WorkingSetSize: 64, StartedAt: '2026-02-30T10:00:00Z' }],
    ])('rejects a Windows census whose row StartedAt is %s', (_label, badRow) => {
        expect(parseWindowsProcessCensus(JSON.stringify(badRow))).toBeUndefined();
        expect(
            parseWindowsProcessCensus(
                JSON.stringify([
                    { ProcessId: 100, ParentProcessId: 1, WorkingSetSize: 4096, StartedAt: '2026-11-09T10:00:00Z' },
                    badRow,
                ])
            )
        ).toBeUndefined();
    });

    it('rejects an unreadable Windows census and rows with missing process fields', () => {
        expect(parseWindowsProcessCensus('{ not json')).toBeUndefined();
        expect(parseWindowsProcessCensus('null')).toBeUndefined();
        expect(
            parseWindowsProcessCensus(
                JSON.stringify({ ProcessId: 400, ParentProcessId: 100, StartedAt: '2026-11-09T10:00:00Z' })
            )
        ).toBeUndefined();
    });

    it('compares stored and current canonical starts at microsecond resolution across explicit offsets', () => {
        expect(compareStoredStart({}, 1, '2026-11-09T10:00:00.1234560Z', '2026-11-09T10:00:00.1234567Z')).toBe('match');
        expect(compareStoredStart({}, 1, '2026-11-09T10:00:00.123456Z', '2026-11-09T10:00:00.1234560Z')).toBe('match');
        expect(compareStoredStart({}, 1, '2026-11-09T10:00:00.000Z', '2026-11-09T11:00:00.000+01:00')).toBe('match');
        expect(compareStoredStart({}, 1, '2026-11-09T10:00:00.000Z', '2026-11-09T05:00:00.000-05:00')).toBe('match');
        expect(compareStoredStart({}, 1, '2026-11-09T10:00:00.001Z', '2026-11-09T10:00:00.999Z')).toBe('mismatch');
        expect(compareStoredStart({}, 1, '2026-11-09T10:00:00.1000000Z', '2026-11-09T10:00:00.9000000Z')).toBe(
            'mismatch'
        );
        expect(compareStoredStart({}, 1, '2026-11-09T10:00:00.000Z', '2026-11-09T10:00:01.0000000Z')).toBe('mismatch');
        expect(compareStoredStart({}, 1, '2026-11-09T10:00:00.000Z', undefined)).toBe('unavailable');
    });

    it('accepts an old Get-Process start when the inherited reader exactly confirms the stored value', () => {
        const oldWindowsStart = '2026-11-09T10:00:00.1234567Z';
        const cimStart = '2026-11-09T10:00:00.1234570Z';
        const inherited = (value: string | undefined) => ({ processStartedAtInherited: () => value });

        expect(compareStoredStart(inherited(oldWindowsStart), 200, oldWindowsStart, cimStart)).toBe('match');
        expect(compareStoredStart(inherited(cimStart), 200, oldWindowsStart, cimStart)).toBe('mismatch');
        expect(compareStoredStart(inherited(undefined), 200, oldWindowsStart, cimStart)).toBe('mismatch');
        expect(
            compareStoredStart(
                { processStartedAtInherited: () => 'Mon Nov  9 10:00:00 2026' },
                200,
                oldWindowsStart,
                cimStart
            )
        ).toBe('mismatch');
        expect(
            observeProcessIdentity(200, oldWindowsStart, {
                kill: () => true as const,
                processStartedAt: () => cimStart,
                processStartedAtInherited: () => oldWindowsStart,
            }).state
        ).toBe('matching');
        expect(compareStoredStart(inherited(oldWindowsStart), 200, oldWindowsStart, undefined)).toBe('match');
        expect(compareStoredStart(inherited(cimStart), 200, oldWindowsStart, undefined)).toBe('unavailable');
        expect(compareStoredStart(inherited(oldWindowsStart), 200, oldWindowsStart, 'not-an-instant')).toBe('match');
        expect(compareStoredStart(inherited(cimStart), 200, oldWindowsStart, 'not-an-instant')).toBe('unavailable');
    });
});

describe('process identity ownership', () => {
    type ProcessRows = NonNullable<ReturnType<ProcessTreeHost['processTable']>>;

    function fixture(
        rows: ProcessRows,
        starts: Array<[number, string]>,
        probeErrors = new Map<number, string>(),
        inheritedStarts?: Array<[number, string]>
    ) {
        const identities = new Map(starts);
        const inheritedIdentities = new Map(inheritedStarts ?? []);
        const signals: Array<[number, Parameters<typeof process.kill>[1]]> = [];
        const windowsTrees: number[] = [];
        const identityQueries: number[] = [];
        const inheritedQueries: number[] = [];
        const host: ProcessTreeHost = {
            platform: () => 'linux',
            processTable: () => rows,
            processStartedAt: (pid) => {
                identityQueries.push(pid);
                return identities.get(pid);
            },
            terminateWindowsTree: (pid) => {
                windowsTrees.push(pid);
            },
            kill: (pid, signal) => {
                if (signal !== 0) {
                    signals.push([pid, signal]);
                    return true;
                }
                const code = probeErrors.get(pid);
                if (code !== undefined) {
                    throw Object.assign(new Error(code), { code });
                }
                const present = rows.some((row) => (pid < 0 ? row.processGroupId === -pid : row.pid === pid));
                if (!present) {
                    throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
                }
                return true;
            },
        };
        if (inheritedStarts !== undefined) {
            host.processStartedAtInherited = (pid) => {
                inheritedQueries.push(pid);
                return inheritedIdentities.get(pid);
            };
        }
        return { host, signals, windowsTrees, identityQueries, inheritedQueries };
    }

    function row(
        pid: number,
        parentPid: number,
        processGroupId: number,
        rssBytes: number,
        sessionOwned = false,
        startedAt?: string
    ): ProcessRows[number] {
        const processRow: ProcessRows[number] = {
            pid,
            parentPid,
            processGroupId,
            rssBytes,
            sessionOwned,
            command: 'fixture',
        };
        if (startedAt !== undefined) {
            processRow.startedAt = startedAt;
        }
        return processRow;
    }

    const originalStart = '2026-11-09T10:00:00.000Z';
    const replacementStart = '2026-11-10T10:00:00.000Z';
    const legacyLocalizedStart = 'So. 20 Dez. 13:47:40 2026';
    const cLocaleStart = 'Mon Nov  9 10:00:00 2026';

    function reusedDescendant() {
        const rows = [
            row(100, 1, 100, 1),
            row(101, 100, 100, 2),
            row(200, 1, 200, 16),
            row(201, 200, 200, 32),
            row(202, 201, 200, 64),
            row(300, 1, 300, 4, true),
            row(301, 300, 300, 8),
            row(400, 1, 400, 128),
        ];
        const starts: Array<[number, string]> = rows.map((entry) => [entry.pid, replacementStart]);
        starts.push([100, originalStart]);
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
        ]);
        return {
            ...fixture(rows, starts),
            tracked,
            tree: createProcessTreeState(tracked),
        };
    }

    it('does not enlist foreign descendants through a positively reused historical PID', () => {
        const { host, tracked, tree } = reusedDescendant();

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(15);
        expect([...tracked.keys()].sort((left, right) => left - right)).toEqual([100, 101, 200, 300, 301]);
        expect(tracked.get(200)).toBe(originalStart);
    });

    it('does not authorize foreign descendant signals through a positively reused historical PID', () => {
        const { host, tree, signals } = reusedDescendant();

        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);

        expect(signals.map(([pid]) => pid).sort((left, right) => left - right)).toEqual([-100, 100, 101, 300, 301]);
    });

    it('rejects descendants of an omitted historical parent with a positively replaced identity', () => {
        const { host, signals } = fixture(
            [row(100, 1, 100, 1), row(201, 200, 200, 32), row(202, 201, 200, 64)],
            [
                [100, originalStart],
                [200, replacementStart],
                [201, replacementStart],
                [202, replacementStart],
            ]
        );
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(1);
        expect([...tracked.keys()]).toEqual([100, 200]);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals.map(([pid]) => pid).sort((left, right) => left - right)).toEqual([-100, 100]);
    });

    it('rejects descendants of an omitted root with a positively replaced identity', () => {
        const { host, signals } = fixture(
            [row(101, 100, 100, 2), row(102, 101, 100, 4)],
            [
                [100, replacementStart],
                [101, replacementStart],
                [102, replacementStart],
            ]
        );
        const tracked = new Map([[100, originalStart]]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(0);
        expect([...tracked.keys()]).toEqual([100]);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals).toEqual([]);
        expect(processTreeAlive(100, tree, 'session', host)).toBe(false);
    });

    it('does not bind descendants of an omitted parent whose identity is unresolved in this census', () => {
        const { host } = fixture(
            [row(100, 1, 100, 1), row(201, 200, 200, 32)],
            [
                [100, originalStart],
                [201, replacementStart],
            ]
        );
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
        expect(tracked.get(200)).toBe(originalStart);
        expect(tracked.has(201)).toBe(false);
        expect(tree.invalidated.size).toBe(0);
        expect(tree.pending.size).toBe(0);
        expect(processTreeAlive(100, tree, 'session', host)).toBe(true);
    });

    it('does not select a new child through a tracked parent whose census start is unresolved', () => {
        const rows = [row(100, 1, 100, 1, false, originalStart), row(400, 300, 300, 64, false, replacementStart)];
        const { host, signals } = fixture(
            rows,
            [
                [100, originalStart],
                [400, replacementStart],
            ],
            new Map([[300, 'ESRCH']]),
            []
        );
        const tracked = new Map([
            [100, originalStart],
            [300, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
        expect(tracked.has(400)).toBe(false);
        expect(tracked.get(300)).toBe(originalStart);
        expect(tree.invalidated.size).toBe(0);
        expect(tree.pending.size).toBe(0);
        expect(processTreeAlive(100, tree, 'session', host)).toBe(true);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals.map(([pid]) => pid)).toEqual([-100, 100]);
    });

    it('selects a new child through a tracked parent whose start matches the current census read', () => {
        const rows = [row(100, 1, 100, 1, false, originalStart), row(400, 300, 300, 64, false, replacementStart)];
        const { host, signals } = fixture(
            rows,
            [
                [100, originalStart],
                [300, originalStart],
                [400, replacementStart],
            ],
            new Map([[300, 'ESRCH']]),
            []
        );
        const tracked = new Map([
            [100, originalStart],
            [300, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(65);
        expect(tracked.get(400)).toBe(replacementStart);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals.map(([pid]) => pid)).toEqual([-100, 400, 300, 100]);
    });

    it('fails closed when a persisted tracked identity has no stored start', () => {
        const rows = [row(100, 1, 100, 1, false, originalStart), row(400, 100, 100, 64, false, replacementStart)];
        const { host, signals } = fixture(rows, [
            [100, originalStart],
            [400, replacementStart],
        ]);
        const tracked = new Map<number, string | undefined>([[100, undefined]]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
        expect(tracked.get(100)).toBeUndefined();
        expect(tracked.has(400)).toBe(false);
        expect(tree.invalidated.size).toBe(0);
        expect(tree.pending.size).toBe(0);
        expect(processTreeAlive(100, tree, 'session', host)).toBe(true);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals).toEqual([]);
    });

    it('keeps a missing-start tracked identity uncertain across a fresh census without a bogus replacement', () => {
        const rows = [
            row(100, 1, 100, 1, false, originalStart),
            row(400, 100, 100, 64, false, replacementStart),
            row(300, 1, 300, 4, false, replacementStart),
        ];
        const { host } = fixture(rows, [
            [100, originalStart],
            [300, replacementStart],
            [400, replacementStart],
        ]);
        const tracked = new Map<number, string | undefined>([
            [100, undefined],
            [300, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
        expect(tracked.get(100)).toBeUndefined();
        expect(tracked.has(400)).toBe(false);
        expect(tree.invalidated.has(100)).toBe(false);
        expect(tree.pending.has(100)).toBe(false);
        expect(tree.invalidated.get(300)?.has(originalStart)).toBe(true);
        expect(processTreeAlive(100, tree, 'session', host)).toBe(true);
    });

    it('does not query historical identities absent from current rows and parent edges', () => {
        const { host, identityQueries } = fixture([row(100, 1, 100, 1)], [[100, originalStart]]);
        const tracked = new Map<number, string>([
            [100, originalStart],
            ...Array.from({ length: 500 }, (_, index): [number, string] => [1_000 + index, originalStart]),
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(1);
        expect(identityQueries).toEqual([100]);
    });

    it('recognizes a legacy localized stored start through the inherited ps read', () => {
        const { host } = fixture([row(200, 1, 200, 30)], [[200, originalStart]], undefined, [
            [200, legacyLocalizedStart],
        ]);

        expect(observeProcessIdentity(200, legacyLocalizedStart, host)).toMatchObject({
            storedStartedAt: legacyLocalizedStart,
            currentStartedAt: originalStart,
            state: 'matching',
        });
        expect(isSameProcess(200, legacyLocalizedStart, host)).toBe(true);
        expect(observeProcessIdentity(200, originalStart, host).state).toBe('matching');
        expect(isSameProcess(200, originalStart, host)).toBe(true);

        const withoutInherited = fixture([row(200, 1, 200, 30)], [[200, originalStart]]);
        expect(observeProcessIdentity(200, legacyLocalizedStart, withoutInherited.host).state).toBe('unknown');
        expect(isSameProcess(200, legacyLocalizedStart, withoutInherited.host)).toBe(true);
    });

    it('keeps a legacy localized stored start unknown when the locale changes', () => {
        const { host } = fixture([row(200, 1, 200, 30, false, originalStart)], [[200, originalStart]], undefined, [
            [200, cLocaleStart],
        ]);

        expect(observeProcessIdentity(200, legacyLocalizedStart, host)).toMatchObject({
            storedStartedAt: legacyLocalizedStart,
            currentStartedAt: originalStart,
            state: 'unknown',
        });
        expect(isSameProcess(200, legacyLocalizedStart, host)).toBe(true);
    });

    it('keeps legacy localized tracked identities live without replacements or uncertainty', () => {
        const rows = [row(100, 1, 100, 1, false, originalStart), row(200, 100, 100, 30, false, originalStart)];
        const { host, signals } = fixture(
            rows,
            [
                [100, originalStart],
                [200, originalStart],
            ],
            undefined,
            [
                [100, legacyLocalizedStart],
                [200, legacyLocalizedStart],
            ]
        );
        const tracked = new Map([
            [100, legacyLocalizedStart],
            [200, legacyLocalizedStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(31);
        expect(tracked.get(100)).toBe(legacyLocalizedStart);
        expect(tracked.get(200)).toBe(legacyLocalizedStart);
        expect(tree.invalidated.size).toBe(0);
        expect(tree.pending.size).toBe(0);
        expect(processTreeAlive(100, tree, 'session', host)).toBe(true);

        const owner = {
            token: 'fixture',
            pid: 100,
            cwd: 'fixture',
            command: 'fixture',
            startedAt: originalStart,
            processStartedAt: legacyLocalizedStart,
            reservedRssBytes: 1024,
            processToken: 'session',
            childPid: 100,
            childStartedAt: legacyLocalizedStart,
            trackedProcesses: [{ pid: 100, startedAt: legacyLocalizedStart }],
            invalidatedProcesses: [],
            pendingProcesses: [],
            orphanUntil: 0,
        };
        expect(reservationRssBytes(owner, host)).toBe(31);
        expect(reservationIsLive(owner, host)).toBe(true);

        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals.map(([pid]) => pid).sort((left, right) => left - right)).toEqual([-100, 100, 200]);
    });

    it('treats an unavailable inherited start probe as unknown rather than replacement', () => {
        const rows = [row(100, 1, 100, 1, false, originalStart), row(200, 100, 100, 30, false, originalStart)];
        const { host, signals } = fixture(
            rows,
            [
                [100, originalStart],
                [200, originalStart],
            ],
            undefined,
            [
                [100, legacyLocalizedStart],
                [200, legacyLocalizedStart],
            ]
        );
        const inheritedReader = host.processStartedAtInherited;
        host.processStartedAtInherited = () => undefined;

        expect(observeProcessIdentity(200, legacyLocalizedStart, host)).toMatchObject({
            storedStartedAt: legacyLocalizedStart,
            currentStartedAt: originalStart,
            state: 'unknown',
        });
        expect(isSameProcess(200, legacyLocalizedStart, host)).toBe(true);

        const tracked = new Map([
            [100, legacyLocalizedStart],
            [200, legacyLocalizedStart],
        ]);
        const tree = createProcessTreeState(tracked);
        expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
        expect(tracked.get(100)).toBe(legacyLocalizedStart);
        expect(tracked.get(200)).toBe(legacyLocalizedStart);
        expect(tree.invalidated.size).toBe(0);
        expect(tree.pending.size).toBe(0);
        expect(processTreeAlive(100, tree, 'session', host)).toBe(true);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals).toEqual([]);

        host.processStartedAtInherited = inheritedReader;
        expect(observeProcessIdentity(200, legacyLocalizedStart, host).state).toBe('matching');
        expect(isSameProcess(200, legacyLocalizedStart, host)).toBe(true);
        expect(sampleProcessTree(100, tree, 'session', host)).toBe(31);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals.map(([pid]) => pid).sort((left, right) => left - right)).toEqual([-100, 100, 200]);
    });

    it('treats a legacy C-format stored start with a differing inherited read as unknown', () => {
        const { host, signals } = fixture([row(200, 1, 200, 30)], [], undefined, [[200, legacyLocalizedStart]]);

        expect(observeProcessIdentity(200, cLocaleStart, host)).toMatchObject({
            storedStartedAt: cLocaleStart,
            currentStartedAt: undefined,
            state: 'unknown',
        });
        expect(isSameProcess(200, cLocaleStart, host)).toBe(true);

        const tracked = new Map([[200, cLocaleStart]]);
        const tree = createProcessTreeState(tracked);
        expect(sampleProcessTree(200, tree, 'session', host)).toBeUndefined();
        expect(tracked.get(200)).toBe(cLocaleStart);
        expect(tree.invalidated.size).toBe(0);
        expect(tree.pending.size).toBe(0);
        expect(processTreeAlive(200, tree, 'session', host)).toBe(true);
        terminateProcessTree(200, 'SIGTERM', tree, 'session', host);
        expect(signals).toEqual([]);
    });

    it('treats a legacy C-format start with a readable canonical mismatch as unknown when the inherited reader is unavailable', () => {
        const { host } = fixture([row(200, 1, 200, 30)], [[200, replacementStart]], undefined, []);

        expect(observeProcessIdentity(200, cLocaleStart, host)).toMatchObject({
            storedStartedAt: cLocaleStart,
            currentStartedAt: replacementStart,
            state: 'unknown',
        });
        expect(isSameProcess(200, cLocaleStart, host)).toBe(true);
        expect(observeProcessIdentity(200, legacyLocalizedStart, host).state).toBe('unknown');
        expect(isSameProcess(200, legacyLocalizedStart, host)).toBe(true);
    });

    it('records a tracked root replacement from a canonical census snapshot without fresh probe evidence', () => {
        const snapshotMismatchStart = '2026-11-09T10:05:00.000Z';
        const { host, signals } = fixture([row(100, 1, 100, 1, false, snapshotMismatchStart)], [], undefined, []);
        const tracked = new Map([[100, originalStart]]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
        expect(tree.invalidated.get(100)?.has(originalStart)).toBe(true);
        expect(tree.pending.has(100)).toBe(true);
        expect(tracked.get(100)).toBe(originalStart);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals).toEqual([]);
    });

    it('withholds the root group signal for a legacy stored start with mismatching snapshot evidence', () => {
        const snapshotMismatchStart = '2026-11-09T10:05:00.000Z';
        const { host, signals } = fixture([row(100, 1, 100, 1, false, snapshotMismatchStart)], [], undefined, []);
        const tracked = new Map([[100, legacyLocalizedStart]]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
        expect(tracked.get(100)).toBe(legacyLocalizedStart);
        expect(tree.invalidated.size).toBe(0);
        expect(tree.pending.size).toBe(0);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals).toEqual([]);
    });

    it('withholds the root group signal when the inherited reader contradicts an unreadable canonical start', () => {
        const { host, signals } = fixture([row(400, 100, 100, 64)], [], undefined, [[100, cLocaleStart]]);
        const tracked = new Map([[100, originalStart]]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
        expect(processTreeAlive(100, tree, 'session', host)).toBe(true);
        expect(rootTreeSignalAuthorized(100, tree, undefined, host)).toBe(false);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals).toEqual([]);
    });

    it('withholds the root group signal when the root census row has no start and no start probe is available', () => {
        const rows = [row(100, 1, 100, 1)];
        const { host, signals } = fixture(rows, [], undefined, []);
        const tracked = new Map([[100, originalStart]]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
        expect(processTreeAlive(100, tree, 'session', host)).toBe(true);
        expect(rootTreeSignalAuthorized(100, tree, rows, host)).toBe(false);
        expect(rootTreeSignalAuthorized(100, tree, undefined, host)).toBe(false);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals).toEqual([]);
    });

    it('withholds the root group signal when a census row links to the unresolved root as parent', () => {
        const rows = [row(400, 100, 100, 1)];
        const { host, signals } = fixture(rows, [], undefined, []);
        const tracked = new Map([[100, originalStart]]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
        expect(processTreeAlive(100, tree, 'session', host)).toBe(true);
        expect(rootTreeSignalAuthorized(100, tree, rows, host)).toBe(false);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals).toEqual([]);
    });

    it.each(['RSS sampling', 'termination', 'liveness'] as const)(
        'rejects replacement readmission from a parent edge observed before its identity change: %s',
        (route) => {
            let rows = [row(100, 1, 100, 1), row(200, 100, 200, 2)];
            const { host, signals } = fixture(rows, []);
            let replacementObserved = false;
            host.processTable = () => rows;
            host.processStartedAt = (pid) => {
                if (pid === 100) {
                    return originalStart;
                }
                if (pid === 200) {
                    if (!replacementObserved) {
                        replacementObserved = true;
                        rows = [row(100, 1, 100, 1), row(200, 1, 200, 2)];
                    }
                    return replacementStart;
                }
                return undefined;
            };
            const tracked = new Map([
                [100, originalStart],
                [200, originalStart],
            ]);
            const tree = createProcessTreeState(tracked);

            const observation = (() => {
                if (route === 'RSS sampling') {
                    return sampleProcessTree(100, tree, 'session', host);
                }
                if (route === 'termination') {
                    terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
                    return signals.some(([pid]) => pid === 200);
                }
                return processTreeAlive(100, tree, 'session', host);
            })();
            const expected = { 'RSS sampling': 1, termination: false, liveness: true }[route];

            expect(observation).toBe(expected);
            expect(rows.find((entry) => entry.pid === 200)?.parentPid).toBe(1);
            expect(tracked.get(200)).toBe(originalStart);
        }
    );

    it('does not bind or signal a PID reused after a census through its stale parent edge', () => {
        const oldChildStart = '2026-11-09T10:00:05.000Z';
        const rows = [
            row(100, 1, 100, 1, false, originalStart),
            row(300, 100, 100, 2, false, originalStart),
            row(400, 300, 100, 64, false, oldChildStart),
        ];
        const { host, signals } = fixture(
            rows,
            [
                [100, originalStart],
                [400, replacementStart],
            ],
            new Map([[300, 'ESRCH']])
        );
        const tracked = new Map([
            [100, originalStart],
            [300, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(67);
        expect(tracked.get(400)).toBe(oldChildStart);
        expect(tracked.get(400)).not.toBe(replacementStart);

        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals.map(([pid]) => pid).sort((left, right) => left - right)).toEqual([-100, 100]);
    });

    it('does not treat a later start read as a replacement when the snapshot row matches the tracked identity', () => {
        const rows = [row(100, 1, 100, 1, false, originalStart), row(200, 100, 200, 2, false, originalStart)];
        const { host, signals, identityQueries } = fixture(rows, [
            [100, originalStart],
            [200, replacementStart],
        ]);
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(3);
        expect(tracked.get(200)).toBe(originalStart);
        expect(tree.invalidated.size).toBe(0);
        expect(tree.pending.size).toBe(0);
        expect(identityQueries).toEqual([]);

        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(tracked.get(200)).toBe(originalStart);
        expect(signals.some(([pid]) => pid === 200)).toBe(false);
    });

    it('tracks and signals a legitimate new row from its snapshot start', () => {
        const newStart = '2026-11-09T10:00:05.000Z';
        const rows = [row(100, 1, 100, 1, false, originalStart), row(101, 100, 100, 4, false, newStart)];
        const { host, signals, identityQueries } = fixture(rows, [
            [100, originalStart],
            [101, newStart],
        ]);
        const tracked = new Map([[100, originalStart]]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(5);
        expect(identityQueries).toEqual([]);
        expect(tracked.get(101)).toBe(newStart);

        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals.map(([pid]) => pid).sort((left, right) => left - right)).toEqual([-100, 100, 101]);
    });

    it.each(['census', 'identity'] as const)(
        'retains replacement uncertainty across unreadable probes after failed %s revalidation',
        (failure) => {
            let phase: 'failed refresh' | 'unreadable' | 'owned' = 'failed refresh';
            let censusCalls = 0;
            const originalRows = [row(100, 1, 100, 1), row(200, 100, 200, 2)];
            const { host, signals } = fixture(originalRows, []);
            host.processTable = () => {
                censusCalls += 1;
                if (phase === 'failed refresh' && censusCalls === 2 && failure === 'census') {
                    return undefined;
                }
                if (phase === 'unreadable') {
                    return [row(100, 1, 100, 1), row(200, 1, 200, 2), row(201, 200, 200, 4)];
                }
                return originalRows;
            };
            host.processStartedAt = (pid) => {
                if (pid === 100) {
                    return originalStart;
                }
                if (pid === 200) {
                    return phase === 'unreadable' ||
                        (phase === 'failed refresh' && failure === 'identity' && censusCalls >= 2)
                        ? undefined
                        : replacementStart;
                }
                return pid === 201 ? replacementStart : undefined;
            };
            const tracked = new Map([
                [100, originalStart],
                [200, originalStart],
            ]);
            const tree = createProcessTreeState(tracked);

            expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
            expect(tree.invalidated.get(200)?.has(originalStart)).toBe(true);
            expect(tree.pending.get(200)).toEqual({ startedAt: originalStart, replacementStartedAt: replacementStart });

            phase = 'unreadable';
            expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
            terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
            expect(signals.some(([pid]) => pid === 200 || pid === 201)).toBe(false);
            expect(tracked.has(201)).toBe(false);
            expect(processTreeAlive(100, tree, 'session', host)).toBe(true);

            phase = 'owned';
            expect(sampleProcessTree(100, tree, 'session', host)).toBe(3);
            expect(tracked.get(200)).toBe(replacementStart);
            expect(tree.pending.size).toBe(0);
            terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
            expect(signals).toContainEqual([200, 'SIGTERM']);
        }
    );

    it('rejects readmission when its known parent changes identity during revalidation', () => {
        let rows = [row(100, 1, 100, 1), row(200, 100, 200, 2)];
        const { host, signals } = fixture(rows, []);
        let parentChanged = false;
        let childReads = 0;
        let censusCalls = 0;
        host.processTable = () => {
            censusCalls += 1;
            return rows;
        };
        host.processStartedAt = (pid) => {
            if (pid === 100) {
                return parentChanged ? replacementStart : originalStart;
            }
            if (pid === 200) {
                childReads += 1;
                if (childReads === 3) {
                    parentChanged = true;
                    rows = [row(100, 1, 100, 1), row(200, 1, 200, 2)];
                }
                return replacementStart;
            }
            return undefined;
        };
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);

        expect(parentChanged).toBe(true);
        expect(censusCalls).toBe(2);
        expect(signals).toEqual([]);
        expect(tracked.get(200)).toBe(originalStart);
        expect(tree.invalidated.get(100)?.has(originalStart)).toBe(true);
        expect(processTreeAlive(100, tree, 'session', host)).toBe(false);
    });

    it('revalidates multiple replacement candidates with one fresh census', () => {
        const rows = [row(100, 1, 100, 1), row(200, 100, 200, 2), row(300, 100, 300, 4)];
        const { host } = fixture(rows, [
            [100, originalStart],
            [200, replacementStart],
            [300, replacementStart],
        ]);
        let censusCalls = 0;
        host.processTable = () => {
            censusCalls += 1;
            return rows;
        };
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
            [300, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(7);
        expect(censusCalls).toBe(2);
        expect(tracked.get(200)).toBe(replacementStart);
        expect(tracked.get(300)).toBe(replacementStart);
    });

    it('does not admit a stale parent edge learned before a fresh-census identity change', () => {
        const thirdStart = '2026-11-11T10:00:00.000Z';
        const firstRows = [
            row(100, 1, 100, 1, false, originalStart),
            row(200, 100, 200, 2, false, replacementStart),
            row(300, 100, 300, 4, false, originalStart),
        ];
        const freshRows = [
            row(100, 1, 100, 1, false, originalStart),
            row(200, 100, 200, 2, false, replacementStart),
            row(300, 100, 300, 4, false, thirdStart),
        ];
        const unrelatedRows = [
            row(100, 1, 100, 1, false, originalStart),
            row(200, 100, 200, 2, false, replacementStart),
            row(300, 1, 300, 64, false, thirdStart),
        ];
        const { host, signals } = fixture(unrelatedRows, []);
        let censusCalls = 0;
        host.processTable = () => {
            censusCalls += 1;
            if (censusCalls === 1) {
                return firstRows;
            }
            if (censusCalls === 2) {
                return freshRows;
            }
            return unrelatedRows;
        };
        host.processStartedAt = (pid) => {
            if (pid === 100) {
                return originalStart;
            }
            if (pid === 200) {
                return replacementStart;
            }
            return undefined;
        };
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
            [300, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
        expect(censusCalls).toBe(2);
        expect(tracked.get(200)).toBe(replacementStart);
        expect(tracked.get(300)).toBe(originalStart);
        expect(tree.invalidated.get(300)?.has(originalStart)).toBe(true);
        expect(tree.pending.get(300)).toEqual({
            startedAt: originalStart,
            replacementStartedAt: thirdStart,
        });

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(3);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals.map(([pid]) => pid)).toEqual([-100, 200, 100]);
        expect(tracked.get(300)).toBe(originalStart);
    });

    it('retires absent tracked processes on snapshot-start censuses without tombstones', () => {
        const rows = [row(100, 1, 100, 1, false, originalStart)];
        const { host } = fixture(rows, []);
        const tracked = new Map([
            [100, originalStart],
            [200, replacementStart],
            [300, replacementStart],
        ]);
        const tree = createProcessTreeState(tracked);
        tree.invalidated.set(200, new Set([originalStart]));
        tree.invalidated.set(300, new Set([originalStart]));
        tree.pending.set(200, { startedAt: replacementStart, replacementStartedAt: originalStart });
        tree.pending.set(300, { startedAt: replacementStart, replacementStartedAt: originalStart });

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(1);
        expect([...tracked.keys()]).toEqual([100]);
        expect(tree.invalidated.size).toBe(0);
        expect(tree.pending.size).toBe(0);
    });

    it('does not retire tracked processes when the census has no snapshot starts', () => {
        const rows = [row(100, 1, 100, 1)];
        const { host } = fixture(rows, [[100, originalStart]]);
        const tracked = new Map([
            [100, originalStart],
            [200, replacementStart],
        ]);
        const tree = createProcessTreeState(tracked);
        tree.invalidated.set(200, new Set([originalStart]));

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(1);
        expect([...tracked.keys()]).toEqual([100, 200]);
        expect(tree.invalidated.get(200)?.has(originalStart)).toBe(true);
    });

    it('retains tracked processes that are the root, present, referenced, or probe-unknown', () => {
        const rows = [row(200, 1, 200, 2, false, originalStart), row(501, 500, 500, 8, false, originalStart)];
        const { host } = fixture(rows, [[500, originalStart]], new Map([[300, 'EPERM']]));
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
            [300, originalStart],
            [400, originalStart],
            [500, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(10);
        expect([...tracked.keys()].sort((left, right) => left - right)).toEqual([100, 200, 300, 500, 501]);
    });

    it('verifies a replacement candidate from the fresh census snapshot without a per-PID read', () => {
        const rows = [row(100, 1, 100, 1, false, originalStart), row(200, 100, 200, 2, false, replacementStart)];
        const { host } = fixture(rows, []);
        host.processTable = () => rows;
        host.processStartedAt = (pid) => (pid === 100 ? originalStart : undefined);
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(3);
        expect(tracked.get(200)).toBe(replacementStart);
        expect(tree.pending.size).toBe(0);
        expect(tree.invalidated.get(200)?.has(originalStart)).toBe(true);
    });

    it('anchors replacement authority from the fresh census snapshot without a per-PID read', () => {
        const rows = [
            row(100, 1, 100, 1, false, originalStart),
            row(200, 100, 200, 2, false, originalStart),
            row(300, 200, 300, 4, false, replacementStart),
        ];
        const { host } = fixture(rows, []);
        host.processTable = () => rows;
        host.processStartedAt = (pid) => {
            if (pid === 100) {
                return originalStart;
            }
            if (pid === 300) {
                return replacementStart;
            }
            return undefined;
        };
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
            [300, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(7);
        expect(tracked.get(300)).toBe(replacementStart);
        expect(tree.pending.size).toBe(0);
    });

    it('keeps pending uncertainty from the current census snapshot when the per-PID read is unavailable', () => {
        const rows = [row(100, 1, 100, 1, false, originalStart), row(200, 1, 200, 2, false, originalStart)];
        const probeErrors = new Map<number, string>([[200, 'ESRCH']]);
        const { host } = fixture(rows, [], probeErrors);
        host.processTable = () => rows;
        host.processStartedAt = (pid) => (pid === 100 ? originalStart : undefined);
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);
        tree.invalidated.set(200, new Set([originalStart]));
        tree.pending.set(200, { startedAt: originalStart, replacementStartedAt: replacementStart });

        expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
        expect(tree.pending.has(200)).toBe(true);
    });

    it('does not enlist an unrelated PID recycled after retirement', () => {
        const thirdStart = '2026-11-12T10:00:00.000Z';
        const absentRows = [row(100, 1, 100, 1, false, originalStart)];
        const unrelatedRows = [row(100, 1, 100, 1, false, originalStart), row(300, 1, 300, 4, false, thirdStart)];
        const probeErrors = new Map<number, string>([[300, 'ESRCH']]);
        const { host, signals } = fixture(unrelatedRows, [], probeErrors);
        let retired = false;
        let censusCalls = 0;
        host.processTable = () => {
            censusCalls += 1;
            return retired ? unrelatedRows : absentRows;
        };
        host.processStartedAt = (pid) => (pid === 100 ? originalStart : undefined);
        const tracked = new Map([
            [100, originalStart],
            [300, replacementStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(1);
        expect([...tracked.keys()]).toEqual([100]);
        expect(tree.invalidated.size).toBe(0);
        expect(tree.pending.size).toBe(0);

        retired = true;
        probeErrors.delete(300);
        expect(sampleProcessTree(100, tree, 'session', host)).toBe(1);
        expect(censusCalls).toBe(2);
        expect(tracked.has(300)).toBe(false);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals.map(([pid]) => pid)).toEqual([-100, 100]);
    });

    it('binds a legitimately reappearing child to its new snapshot start after retirement', () => {
        const thirdStart = '2026-11-12T10:00:00.000Z';
        const absentRows = [row(100, 1, 100, 1, false, originalStart)];
        const reappearedRows = [row(100, 1, 100, 1, false, originalStart), row(300, 100, 300, 4, false, thirdStart)];
        const probeErrors = new Map<number, string>([[300, 'ESRCH']]);
        const { host } = fixture(reappearedRows, [], probeErrors);
        let retired = false;
        let censusCalls = 0;
        host.processTable = () => {
            censusCalls += 1;
            return retired ? reappearedRows : absentRows;
        };
        host.processStartedAt = (pid) => (pid === 100 ? originalStart : undefined);
        const tracked = new Map([
            [100, originalStart],
            [300, replacementStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(1);
        expect([...tracked.keys()]).toEqual([100]);
        expect(tree.invalidated.size).toBe(0);

        retired = true;
        probeErrors.delete(300);
        expect(sampleProcessTree(100, tree, 'session', host)).toBe(5);
        expect(censusCalls).toBe(2);
        expect(tracked.get(300)).toBe(thirdStart);
        expect(tree.invalidated.size).toBe(0);
    });

    it('binds a retired PID first observed in the fresh census to its snapshot start', () => {
        const thirdStart = '2026-11-11T10:00:00.000Z';
        const firstRows = [row(100, 1, 100, 1, false, originalStart), row(200, 100, 200, 2, false, replacementStart)];
        const freshRows = [
            row(100, 1, 100, 1, false, originalStart),
            row(200, 100, 200, 2, false, replacementStart),
            row(300, 100, 300, 4, false, thirdStart),
        ];
        const probeErrors = new Map<number, string>([[300, 'ESRCH']]);
        const { host } = fixture(freshRows, [], probeErrors);
        let censusCalls = 0;
        host.processTable = () => {
            censusCalls += 1;
            return censusCalls === 1 ? firstRows : freshRows;
        };
        host.processStartedAt = (pid) => (pid === 100 ? originalStart : undefined);
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
            [300, replacementStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(7);
        expect(censusCalls).toBe(2);
        expect(tracked.get(200)).toBe(replacementStart);
        expect(tracked.get(300)).toBe(thirdStart);
        expect(tree.invalidated.has(300)).toBe(false);
        expect(tree.pending.size).toBe(0);
    });

    it('keeps absent invalidated parent uncertainty while a linked child is possible', () => {
        const rows = [row(100, 1, 100, 1), row(200, 100, 200, 2), row(300, 200, 300, 4)];
        const probeErrors = new Map<number, string>();
        const { host } = fixture(rows, [], probeErrors);
        let phase: 1 | 2 = 1;
        let censusCalls = 0;
        host.processTable = () => {
            censusCalls += 1;
            if (phase === 1 && censusCalls === 2) {
                return undefined;
            }
            return rows;
        };
        host.processStartedAt = (pid) => {
            if (pid === 100) {
                return originalStart;
            }
            if (pid === 200) {
                return phase === 1 ? replacementStart : undefined;
            }
            return undefined;
        };
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
        expect(tree.invalidated.get(200)?.has(originalStart)).toBe(true);
        expect(tree.pending.has(200)).toBe(true);

        phase = 2;
        probeErrors.set(200, 'ESRCH');
        expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
        expect(tree.pending.has(200)).toBe(true);
        expect(tracked.has(300)).toBe(false);
    });

    it('keeps the tree live while an absent invalidated parent has a possible child', () => {
        const rows = [row(200, 100, 200, 2), row(300, 200, 300, 4)];
        const { host } = fixture(rows, [], new Map([[200, 'ESRCH']]));
        host.processStartedAt = () => undefined;
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);
        tree.invalidated.set(200, new Set([originalStart]));
        tree.pending.set(200, { startedAt: originalStart, replacementStartedAt: replacementStart });

        expect(processTreeAlive(100, tree, 'session', host)).toBe(true);
        expect(tree.pending.has(200)).toBe(true);
    });

    it('retains uncertainty for a present ownership anchor with an unreadable identity', () => {
        const rows = [row(100, 1, 100, 1), row(200, 100, 200, 2), row(300, 100, 300, 4)];
        const { host } = fixture(rows, []);
        let anchorReads = 0;
        host.processStartedAt = (pid) => {
            if (pid === 100) {
                return originalStart;
            }
            if (pid === 200) {
                anchorReads += 1;
                return anchorReads <= 2 ? originalStart : undefined;
            }
            if (pid === 300) {
                return replacementStart;
            }
            return undefined;
        };
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
            [300, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
        expect(anchorReads).toBeGreaterThanOrEqual(3);
    });

    it('rejects an unauthorised potential descendant when its ownership anchor exits', () => {
        const rows = [row(100, 1, 100, 1), row(200, 100, 200, 2), row(300, 200, 300, 4)];
        const { host, signals } = fixture(rows, [], new Map([[200, 'ESRCH']]));
        let anchorReads = 0;
        host.processStartedAt = (pid) => {
            if (pid === 100) {
                return originalStart;
            }
            if (pid === 200) {
                anchorReads += 1;
                return anchorReads <= 2 ? originalStart : undefined;
            }
            if (pid === 300) {
                return replacementStart;
            }
            return undefined;
        };
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
            [300, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
        expect(tracked.get(300)).toBe(originalStart);
        expect(tree.invalidated.get(300)?.has(originalStart)).toBe(true);
        expect(tree.pending.get(300)).toEqual({ startedAt: originalStart, replacementStartedAt: replacementStart });
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals.map(([pid]) => pid)).toEqual([-100, 100]);
    });

    it('restores only identity-matching owner facts and isolates command lifecycles', () => {
        const facts = {
            invalidatedProcesses: [{ pid: 200, startedAt: originalStart }],
            pendingProcesses: [{ pid: 200, startedAt: originalStart, replacementStartedAt: replacementStart }],
        };
        const restored = createProcessTreeState(new Map([[200, originalStart]]), facts);
        expect(restored.invalidated.get(200)?.has(originalStart)).toBe(true);
        expect(restored.pending.has(200)).toBe(true);

        const anotherIdentity = createProcessTreeState(new Map([[200, replacementStart]]), facts);
        expect(anotherIdentity.invalidated.size).toBe(0);
        expect(anotherIdentity.pending.size).toBe(0);

        const legacy = createProcessTreeState(new Map([[200, originalStart]]));
        expect(legacy.invalidated.size).toBe(0);
        expect(legacy.pending.size).toBe(0);
    });

    it('rejects retirement facts without a start identity in a partial snapshot', () => {
        const tree = createProcessTreeState(new Map([[200, originalStart]]), {
            childPid: 200,
            invalidatedProcesses: [{ pid: 200 }],
        });

        expect(tree.identities.get(200)).toBe(originalStart);
        expect(tree.invalidated.size).toBe(0);
        expect(tree.pending.size).toBe(0);
    });

    it('preserves identity-scoped retirement and fresh bindings across reservation RSS reconstruction', () => {
        const rows = [row(200, 1, 200, 2), row(201, 200, 200, 4)];
        const { host } = fixture(rows, [[201, replacementStart]]);
        const owner = {
            token: 'fixture',
            pid: 900,
            cwd: 'fixture',
            command: 'fixture',
            startedAt: originalStart,
            processStartedAt: originalStart,
            reservedRssBytes: 1024,
            processToken: 'session',
            childPid: 200,
            childStartedAt: originalStart,
            trackedProcesses: [{ pid: 200, startedAt: originalStart }],
            invalidatedProcesses: [{ pid: 200, startedAt: originalStart }],
            pendingProcesses: [{ pid: 200, startedAt: originalStart, replacementStartedAt: replacementStart }],
        };
        expect(reservationRssBytes(owner, host)).toBeUndefined();
        expect(reservationRssBytes(owner, host)).toBeUndefined();

        const reboundOwner = {
            ...owner,
            trackedProcesses: [{ pid: 200, startedAt: replacementStart }],
            pendingProcesses: [],
        };
        const reboundHost: ProcessTreeHost = {
            ...host,
            processStartedAt: (pid) => (pid === 200 ? replacementStart : host.processStartedAt(pid)),
        };
        expect(reservationRssBytes(reboundOwner, reboundHost)).toBe(6);
        const legacyOwner = { ...owner, invalidatedProcesses: undefined, pendingProcesses: undefined };
        const originalHost: ProcessTreeHost = {
            ...host,
            processStartedAt: (pid) => (pid === 200 ? originalStart : host.processStartedAt(pid)),
        };
        expect(reservationRssBytes(legacyOwner, originalHost)).toBe(6);
        expect(reservationRssBytes(legacyOwner, host)).toBeUndefined();
    });

    function partialLeaseOwner() {
        return {
            token: 'fixture',
            pid: 900,
            cwd: 'fixture',
            command: 'fixture',
            startedAt: originalStart,
            processStartedAt: originalStart,
            reservedRssBytes: 1024,
            processToken: 'session',
            childPid: 200,
            childStartedAt: originalStart,
            orphanUntil: 0,
        };
    }

    it.each([
        { name: 'missing', trackedProcesses: undefined },
        { name: 'empty', trackedProcesses: [] },
        { name: 'unrelated', trackedProcesses: [{ pid: 300, startedAt: originalStart }] },
    ])('rejects a reused recorded child from a $name lease identity list', ({ trackedProcesses }) => {
        const { host } = fixture([row(200, 1, 200, 30)], [[200, replacementStart]]);
        const owner = { ...partialLeaseOwner(), trackedProcesses };
        const observed = { rss: reservationRssBytes(owner, host), live: reservationIsLive(owner, host) };

        expect(observed).toEqual({ rss: 0, live: false });
    });

    it.each([
        { name: 'matching', startedAt: originalStart, rss: 30 },
        { name: 'unreadable', startedAt: undefined, rss: undefined },
    ])('retains a recorded child that remains $name in a partial lease', ({ startedAt, rss }) => {
        const { host } = fixture([row(200, 1, 200, 30)], startedAt === undefined ? [] : [[200, startedAt]]);
        const owner = { ...partialLeaseOwner(), trackedProcesses: [] };

        expect({ rss: reservationRssBytes(owner, host), live: reservationIsLive(owner, host) }).toEqual({
            rss,
            live: true,
        });
    });

    it('uses the known tracked child identity when the legacy child start is missing', () => {
        const { host } = fixture([row(200, 1, 200, 30)], [[200, replacementStart]]);
        const owner = {
            ...partialLeaseOwner(),
            childStartedAt: undefined,
            trackedProcesses: [{ pid: 200, startedAt: originalStart }],
        };

        expect({ rss: reservationRssBytes(owner, host), live: reservationIsLive(owner, host) }).toEqual({
            rss: 0,
            live: false,
        });
    });

    it('does not revive a retired tracked child identity through a missing legacy start', () => {
        const { host } = fixture([row(200, 1, 200, 30)], []);
        const owner = {
            ...partialLeaseOwner(),
            childStartedAt: undefined,
            trackedProcesses: [{ pid: 200, startedAt: originalStart }],
            invalidatedProcesses: [{ pid: 200, startedAt: originalStart }],
        };

        expect({ rss: reservationRssBytes(owner, host), live: reservationIsLive(owner, host) }).toEqual({
            rss: 0,
            live: false,
        });
    });

    it('keeps a fresh tracked child binding ahead of the immutable legacy tuple', () => {
        const { host } = fixture([row(200, 1, 200, 30)], [[200, replacementStart]]);
        const owner = {
            ...partialLeaseOwner(),
            trackedProcesses: [{ pid: 200, startedAt: replacementStart }],
            invalidatedProcesses: [{ pid: 200, startedAt: originalStart }],
        };

        expect({ rss: reservationRssBytes(owner, host), live: reservationIsLive(owner, host) }).toEqual({
            rss: 30,
            live: true,
        });
        expect(reservationProcessTree(owner).identities.get(200)).toBe(replacementStart);
    });

    it('retains an owner-dead reservation with unreadable pending ownership and releases a proved empty one', () => {
        const { host } = fixture([row(200, 1, 200, 2)], []);
        const owner = {
            token: 'fixture',
            pid: 900,
            cwd: 'fixture',
            command: 'fixture',
            startedAt: originalStart,
            processStartedAt: originalStart,
            reservedRssBytes: 1024,
            processToken: 'session',
            childPid: 100,
            childStartedAt: originalStart,
            orphanUntil: 0,
            trackedProcesses: [{ pid: 200, startedAt: originalStart }],
            invalidatedProcesses: [{ pid: 200, startedAt: originalStart }],
            pendingProcesses: [{ pid: 200, startedAt: originalStart, replacementStartedAt: replacementStart }],
        };
        expect(reservationIsLive(owner, host)).toBe(true);
        const exited = fixture([], []).host;
        expect(reservationIsLive(owner, exited)).toBe(false);
    });

    it('does not revive a retired legacy child identity when its later start read is unavailable', () => {
        const { host } = fixture([row(200, 1, 200, 2)], []);
        const owner = {
            token: 'fixture',
            pid: 900,
            cwd: 'fixture',
            command: 'fixture',
            startedAt: originalStart,
            processStartedAt: originalStart,
            reservedRssBytes: 1024,
            processToken: 'session',
            childPid: 200,
            childStartedAt: originalStart,
            orphanUntil: 0,
            trackedProcesses: [{ pid: 200, startedAt: originalStart }],
            invalidatedProcesses: [{ pid: 200, startedAt: originalStart }],
            pendingProcesses: [],
        };
        expect(reservationIsLive(owner, host)).toBe(false);
        expect(reservationIsLive({ ...owner, invalidatedProcesses: [] }, host)).toBe(true);
        expect(
            reservationIsLive({ ...owner, invalidatedProcesses: [{ pid: 200, startedAt: replacementStart }] }, host)
        ).toBe(true);
    });

    it.each(['linux', 'win32'] as const)(
        'samples a legacy child without a recorded start without fabricating retirement on %s',
        (hostPlatform) => {
            const { host } = fixture(
                [row(200, 1, 200, 2), row(201, 200, 200, 4)],
                [
                    [200, replacementStart],
                    [201, replacementStart],
                ]
            );
            host.platform = () => hostPlatform;
            const owner = {
                token: 'fixture',
                pid: 900,
                cwd: 'fixture',
                command: 'fixture',
                startedAt: originalStart,
                processStartedAt: originalStart,
                reservedRssBytes: 1024,
                processToken: 'session',
                childPid: 200,
                trackedProcesses: [],
                orphanUntil: 0,
            };
            const tree = reservationProcessTree(owner);
            expect(tree.identities.has(200)).toBe(false);
            expect(sampleProcessTree(200, tree, 'session', host)).toBe(6);
            expect(tree.invalidated.size).toBe(0);
            expect(tree.pending.size).toBe(0);
            expect(reservationRssBytes(owner, host)).toBe(6);
            expect(reservationIsLive(owner, host)).toBe(true);
        }
    );

    it.each([
        { authority: 'session token', parentPid: 1, sessionOwned: true },
        { authority: 'owned parent', parentPid: 100, sessionOwned: false },
    ])('refreshes a reused PID only after current $authority admission', ({ parentPid, sessionOwned }) => {
        const { host, signals } = fixture(
            [row(100, 1, 100, 1), row(200, parentPid, 200, 2, sessionOwned)],
            [
                [100, originalStart],
                [200, replacementStart],
            ]
        );
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(3);
        expect(tracked.get(200)).toBe(replacementStart);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals).toContainEqual([200, 'SIGTERM']);
    });

    it('retains token-owned processes whose start identity is unreadable without signaling them individually', () => {
        const { host, signals } = fixture([row(200, 1, 200, 1, true)], []);
        const tracked = new Map([[100, originalStart]]);
        const tree = createProcessTreeState(tracked);

        expect(processTreeAlive(100, tree, 'session', host)).toBe(true);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals.some(([pid]) => pid === 200)).toBe(false);
    });

    it('retains an owned descendant whose start identity is unreadable without a Unix group probe', () => {
        const { host } = fixture([row(200, 100, 200, 1)], []);
        host.platform = () => 'win32';

        expect(processTreeAlive(100, createProcessTreeState(new Map([[100, originalStart]])), 'session', host)).toBe(
            true
        );
    });

    it('does not signal a replacement root group while retaining token and exact-identity descendants', () => {
        const { host, signals } = fixture(
            [row(100, 1, 100, 1), row(101, 100, 100, 2), row(300, 1, 300, 4, true), row(400, 1, 400, 8)],
            [
                [100, replacementStart],
                [101, replacementStart],
                [300, replacementStart],
                [400, originalStart],
            ]
        );
        const tracked = new Map([
            [100, originalStart],
            [400, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        terminateProcessTree(100, 'SIGKILL', tree, 'session', host);

        expect(signals.map(([pid]) => pid).sort((left, right) => left - right)).toEqual([300, 400]);
    });

    it('does not keep a replacement root group alive as the original owned group', () => {
        const { host } = fixture(
            [row(100, 1, 100, 1), row(101, 100, 100, 2)],
            [
                [100, replacementStart],
                [101, replacementStart],
            ]
        );

        expect(processTreeAlive(100, createProcessTreeState(new Map([[100, originalStart]])), 'session', host)).toBe(
            false
        );
    });

    it('does not authorize Windows tree termination from a positively reused root', () => {
        const { host, signals, windowsTrees } = fixture(
            [row(100, 1, 100, 1), row(400, 1, 400, 8)],
            [
                [100, replacementStart],
                [400, originalStart],
            ]
        );
        host.platform = () => 'win32';

        terminateProcessTree(
            100,
            'SIGKILL',
            createProcessTreeState(
                new Map([
                    [100, originalStart],
                    [400, originalStart],
                ])
            ),
            'session',
            host
        );

        expect(windowsTrees).toEqual([]);
        expect(signals).toEqual([[400, 'SIGKILL']]);
    });

    it('keeps Windows tree termination for a matching root', () => {
        const { host, signals, windowsTrees } = fixture([row(100, 1, 100, 1)], [[100, originalStart]]);
        host.platform = () => 'win32';

        terminateProcessTree(100, 'SIGTERM', createProcessTreeState(new Map([[100, originalStart]])), 'session', host);

        expect(windowsTrees).toEqual([100]);
        expect(signals).toEqual([]);
    });

    it('keeps the original group authoritative after its leader exits', () => {
        const { host, signals } = fixture([row(101, 1, 100, 2)], [[101, originalStart]]);
        const tracked = new Map([[100, originalStart]]);
        const tree = createProcessTreeState(tracked);

        expect(processTreeAlive(100, tree, 'session', host)).toBe(true);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals).toEqual([[-100, 'SIGTERM']]);
    });

    it.each(['EPERM', 'EACCES'])('rejects a positively different start even when the PID probe returns %s', (code) => {
        const { host } = fixture([row(200, 1, 200, 1)], [[200, replacementStart]], new Map([[200, code]]));

        expect(isSameProcess(200, originalStart, host)).toBe(false);
    });

    it.each(
        ['EPERM', 'EACCES'].flatMap((code) => [
            { label: 'matching', startedAt: originalStart, code },
            { label: 'unreadable', startedAt: undefined, code },
        ])
    )('keeps a $code $label identity live without authorizing an unknown signal', ({ startedAt, code }) => {
        const { host, signals } = fixture(
            [row(200, 1, 200, 1)],
            startedAt === undefined ? [] : [[200, startedAt]],
            new Map([
                [200, code],
                [-100, 'ESRCH'],
            ])
        );
        const tracked = new Map([[200, originalStart]]);
        const tree = createProcessTreeState(tracked);

        expect(isSameProcess(200, originalStart, host)).toBe(true);
        expect(processTreeAlive(100, tree, 'session', host)).toBe(true);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals.some(([pid]) => pid === 200)).toBe(startedAt !== undefined);
    });

    it('accepts one conclusive exit census without rescanning', async () => {
        const { host } = fixture([], []);
        const processTable = vi
            .fn<ProcessTreeHost['processTable']>()
            .mockReturnValueOnce([])
            .mockReturnValue(undefined);
        host.processTable = processTable;
        const observations: ProcessTreeObservation[] = [];

        expect(
            await waitForProcessTreeExit(100, createProcessTreeState(), 'session', 0, host, (observation) =>
                observations.push(observation)
            )
        ).toBe(true);
        expect(processTable).toHaveBeenCalledTimes(1);
        expect(observations).toEqual([
            { census: 'available', processGroupProbe: { state: 'absent', errno: 'ESRCH' }, blockedBy: 'none' },
        ]);
    });

    it.each([
        { first: 'owned process', final: 'clean' },
        { first: 'unavailable', final: 'clean' },
        { first: 'owned process', final: 'unavailable' },
        { first: 'unavailable', final: 'unavailable' },
    ])('uses the final deadline exit census after $first proof becomes $final', async ({ first, final }) => {
        const { host } = fixture([], []);
        const processTable = vi
            .fn<ProcessTreeHost['processTable']>()
            .mockReturnValueOnce(first === 'owned process' ? [row(100, 1, 100, 1)] : undefined)
            .mockReturnValueOnce(final === 'clean' ? [] : undefined);
        host.processTable = processTable;
        const observations: ProcessTreeObservation[] = [];

        expect(
            await waitForProcessTreeExit(100, createProcessTreeState(), 'session', 0, host, (observation) =>
                observations.push(observation)
            )
        ).toBe(final === 'clean');
        expect(processTable).toHaveBeenCalledTimes(2);
        let expectedObservation: ProcessTreeObservation;
        if (final === 'clean') {
            expectedObservation = {
                census: 'available',
                processGroupProbe: { state: 'absent', errno: 'ESRCH' },
                blockedBy: 'none',
            };
        } else {
            expectedObservation = {
                census: 'unavailable',
                processGroupProbe: { state: 'unobserved' },
                blockedBy: 'census',
            };
        }
        expect(observations).toEqual([expectedObservation]);
    });

    it('keeps an unavailable census fail-closed', () => {
        const { host } = fixture([], []);
        host.processTable = () => undefined;
        const observations: unknown[] = [];

        expect(
            processTreeAlive(100, createProcessTreeState(), 'session', host, (observation) =>
                observations.push(observation)
            )
        ).toBe(true);
        expect(observations).toEqual([
            { census: 'unavailable', processGroupProbe: { state: 'unobserved' }, blockedBy: 'census' },
        ]);
    });

    it('records the group permission error that blocks exit proof', () => {
        const { host } = fixture([], [], new Map([[-100, 'EPERM']]));
        const observations: unknown[] = [];

        expect(
            processTreeAlive(100, createProcessTreeState(), 'session', host, (observation) =>
                observations.push(observation)
            )
        ).toBe(true);
        expect(observations).toEqual([
            {
                census: 'available',
                processGroupProbe: { state: 'unknown', errno: 'EPERM' },
                blockedBy: 'process-group',
            },
        ]);
    });

    it('records the stored and current identity and errno of the tracked process blocking exit proof', () => {
        const { host } = fixture([row(200, 1, 200, 1)], [[200, originalStart]], new Map([[200, 'EPERM']]));
        const observations: unknown[] = [];

        expect(
            processTreeAlive(
                100,
                createProcessTreeState(new Map([[200, originalStart]])),
                'session',
                host,
                (observation) => observations.push(observation)
            )
        ).toBe(true);
        expect(observations).toEqual([
            {
                census: 'available',
                processGroupProbe: { state: 'absent', errno: 'ESRCH' },
                blockedBy: 'tracked-process',
                blockingTracked: {
                    pid: 200,
                    storedStartedAt: originalStart,
                    currentStartedAt: originalStart,
                    state: 'matching',
                    signalZero: { state: 'unknown', errno: 'EPERM' },
                },
            },
        ]);
    });
});
