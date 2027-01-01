import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { psStartTimeEnvironment, runGuardedCommand } from '../resourceGuard.ts';
import { parseCLocaleStartTime } from '../resourceGuardProcessStart.ts';
import { processIsGone, type ProcessTreeHost } from '../resourceGuardProcessTree.ts';
import { createGuardStorage, type StorageProcessIdentity } from '../resourceGuardStorage.ts';

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const HEALTHY_RSS = 32 * MIB;
const RSS_LIMIT = 512 * MIB;
const EXCESS_RSS = 768 * MIB;
const COMMAND_TIMEOUT_MS = 10_000;
const CLEANUP_HEADROOM_MS = 15_000;

type Scenario = 'disk' | 'host-memory' | 'safe' | 'rss-cap';

function readProcessStart(pid: number): string | undefined {
    const result = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        env: psStartTimeEnvironment(),
    });
    if (result.error !== undefined) {
        throw result.error;
    }
    return result.status === 0 ? parseCLocaleStartTime(result.stdout.trim()) : undefined;
}

async function runRuntimeScenario(scenario: Scenario, fallbackExit: number) {
    const root = mkdtempSync(join(realpathSync(tmpdir()), `rg-runtime-${scenario}-`));
    const admissionRoot = join(root, 'admission');
    mkdirSync(admissionRoot);

    let child: StorageProcessIdentity | undefined;
    let payloadPath: string | undefined;
    let runtimeSamples = 0;
    let missingSamples = 0;
    let lowReserveSamples = 0;
    let stopping = false;
    const processHost: ProcessTreeHost = {
        platform: () => process.platform,
        processTable: () => {
            if (child === undefined || stopping) {
                return [];
            }
            runtimeSamples += 1;
            if (runtimeSamples > 1 && scenario !== 'rss-cap') {
                missingSamples += 1;
                return undefined;
            }
            return [
                {
                    pid: child.pid,
                    parentPid: process.pid,
                    processGroupId: child.pid,
                    rssBytes: runtimeSamples > 1 ? EXCESS_RSS : HEALTHY_RSS,
                    startedAt: child.startedAt,
                    sessionOwned: true,
                    command: 'owned inert runtime-pressure child',
                },
            ];
        },
        processStartedAt: readProcessStart,
        kill: (pid, signal) => {
            if (child === undefined || Math.abs(pid) !== child.pid) {
                throw new Error('runtime-pressure fixture refused a foreign signal target');
            }
            if (signal !== 0) {
                if (readProcessStart(child.pid) !== child.startedAt) {
                    throw Object.assign(new Error('owned runtime-pressure child exited'), { code: 'ESRCH' });
                }
                stopping = true;
            }
            return process.kill(pid, signal);
        },
        terminateWindowsTree: () => {
            throw new Error('runtime-pressure fixture requires POSIX process signaling');
        },
    };

    try {
        const result = await runGuardedCommand({
            command: process.execPath,
            args: ['-e', `setTimeout(() => process.exit(${fallbackExit}), 30_000)`],
            profile: 'focused',
            timeoutMs: COMMAND_TIMEOUT_MS,
            sampleIntervalMs: 10,
            hostSampleIntervalMs: 0,
            maxRssBytes: RSS_LIMIT,
            memoryReserveBytes: GIB,
            diskReserveBytes: 5 * GIB,
            memorySampler: () => {
                if (scenario === 'host-memory' && runtimeSamples > 1) {
                    lowReserveSamples += 1;
                    return 512 * MIB;
                }
                return 16 * GIB;
            },
            diskSampler: () => {
                if (scenario === 'disk' && runtimeSamples > 1) {
                    lowReserveSamples += 1;
                    return 2 * GIB;
                }
                return 50 * GIB;
            },
            admissionRoot,
            storageRoot: join(root, 'storage'),
            processHost,
            processSnapshot: () => ({ status: 'unavailable' }),
            storageHost: {
                sessionState: () => {
                    if (child === undefined || processIsGone(child.pid)) {
                        return 'dead';
                    }
                    return 'alive';
                },
            },
            storageFactory: (input) => {
                const storage = createGuardStorage(input);
                payloadPath = storage.payloadPath();
                return {
                    ...storage,
                    recordProcesses: (spawnedChild, tracked) => {
                        if (spawnedChild !== undefined) {
                            child = spawnedChild;
                        }
                        storage.recordProcesses(spawnedChild, tracked);
                    },
                };
            },
        });

        expect(result.code).toBeNull();
        expect(result.signal).toBe('SIGTERM');
        expect(result.termination?.childSignal).toBe('SIGTERM');
        expect(result.cleanupEvidence).toMatchObject({ process: 'exited', storage: 'removed' });
        expect(result.cleanupUnproved).toBeUndefined();
        expect(result.retainedStorage).toBeUndefined();
        expect(payloadPath).toBeDefined();
        expect(existsSync(payloadPath ?? root)).toBe(false);
        expect(child).toBeDefined();
        expect(child !== undefined && processIsGone(child.pid)).toBe(true);

        return { result, runtimeSamples, missingSamples, lowReserveSamples };
    } finally {
        if (child !== undefined && !processIsGone(child.pid)) {
            throw new Error(`runtime-pressure child still alive; retained fixture at ${root}`);
        }
        rmSync(root, { recursive: true, force: true });
    }
}

describe.skipIf(process.platform === 'win32')(
    'resourceGuard due runtime pressure with unavailable RSS',
    { timeout: COMMAND_TIMEOUT_MS + CLEANUP_HEADROOM_MS },
    () => {
        it.each([
            ['disk', 71],
            ['host-memory', 73],
        ] as const)('stops for %s pressure after RSS becomes unavailable', async (scenario, fallbackExit) => {
            const observed = await runRuntimeScenario(scenario, fallbackExit);

            expect(observed.result.reason).toBe('pressure');
            expect(observed.result.monitorStop).toBeUndefined();
            expect(observed.result.peakRssBytes).toBe(HEALTHY_RSS);
            expect(observed.missingSamples).toBeGreaterThan(0);
            expect(observed.lowReserveSamples).toBeGreaterThan(0);
        });

        it('still stops for monitoring failure when reserves stay safe and RSS stays unavailable', async () => {
            const observed = await runRuntimeScenario('safe', 79);

            expect(observed.result.reason).toBe('monitor');
            expect(observed.result.monitorStop).toEqual({ source: 'runtime-process-tree', failureStreak: 12 });
            expect(observed.result.peakRssBytes).toBe(HEALTHY_RSS);
            expect(observed.missingSamples).toBeGreaterThanOrEqual(12);
            expect(observed.lowReserveSamples).toBe(0);
        });

        it('still stops for memory when a known RSS sample exceeds the command cap', async () => {
            const observed = await runRuntimeScenario('rss-cap', 83);

            expect(observed.result.reason).toBe('memory');
            expect(observed.result.monitorStop).toBeUndefined();
            expect(observed.result.peakRssBytes).toBe(EXCESS_RSS);
            expect(observed.runtimeSamples).toBeGreaterThan(1);
            expect(observed.missingSamples).toBe(0);
            expect(observed.lowReserveSamples).toBe(0);
        });
    }
);
