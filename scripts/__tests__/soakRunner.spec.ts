import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { runSoak, type SoakSessionAdapter } from '../soak/runner';
import {
    createTempSoakWorkspace,
    type SleepInhibitorSpawn,
    type SpawnedSleepProcess,
    startSleepInhibitor,
} from '../soak/runtimeGuards';
import { parseSoakLog } from '../soak/telemetry';
import { parseSoakArgs } from '../soakTest';

const MIB = 1024 * 1024;

describe('soak runner', () => {
    it('writes one JSONL line per interval, paces real-time sleep, and scores violations', async () => {
        let fakeNowMs = 0;
        const sleepCalls: number[] = [];
        let resetCount = 0;
        let disposed = false;

        const session: SoakSessionAdapter = {
            engine: 'web',
            runCycle({ cycleIndex }) {
                return Promise.resolve({
                    dropouts: cycleIndex === 2 ? 1 : 0,
                    clockAudioDriftMs: 2,
                    undoDurationMs: 10,
                    saveDurationMs: 40,
                    memory: {
                        rssBytes: 240 * MIB,
                        heapUsedBytes: 140 * MIB,
                        heapTotalBytes: 190 * MIB,
                    },
                });
            },
            resetNewProject() {
                resetCount += 1;
                return Promise.resolve({
                    rssBytes: 180 * MIB,
                    heapUsedBytes: 90 * MIB,
                    heapTotalBytes: 130 * MIB,
                });
            },
            dispose() {
                disposed = true;
                return Promise.resolve();
            },
        };

        const workspace = createTempSoakWorkspace();
        const outPath = `${workspace.dir}/soak-out.jsonl`;

        const strictResult = await runSoak({
            session,
            durationMs: 240_000,
            sampleIntervalMs: 60_000,
            resetIntervalMs: 120_000,
            outPath,
            readOpenFiles: () => 25,
            nowMs: () => fakeNowMs,
            sleepMs: (ms) => {
                sleepCalls.push(ms);
                fakeNowMs += ms;
                return Promise.resolve();
            },
            sleepPrevent: false,
            workspace,
        });

        expect(disposed).toBe(true);
        expect(existsSync(workspace.dir)).toBe(false);
        expect(resetCount).toBe(2);
        expect(sleepCalls).toEqual([60_000, 60_000, 60_000, 60_000]);
        expect(strictResult.samples).toHaveLength(4);
        expect(strictResult.samples.map((sample) => sample.memory.afterNewProject)).toEqual([true, false, true, false]);
        expect(strictResult.samples.map((sample) => sample.memory.rssBytes)).toEqual([
            180 * MIB,
            240 * MIB,
            180 * MIB,
            240 * MIB,
        ]);
        expect(strictResult.samples.map((sample) => sample.memory.heapUsedBytes)).toEqual([
            90 * MIB,
            140 * MIB,
            90 * MIB,
            140 * MIB,
        ]);
        expect(strictResult.exitCode).toBe(1);
        expect(strictResult.report.ok).toBe(false);

        const observeWorkspace = createTempSoakWorkspace();
        const observeOutPath = `${observeWorkspace.dir}/soak-observe.jsonl`;
        let observeNowMs = 0;
        const observeResult = await runSoak({
            session,
            durationMs: 180_000,
            sampleIntervalMs: 60_000,
            resetIntervalMs: 120_000,
            outPath: observeOutPath,
            observeOnly: true,
            readOpenFiles: () => 25,
            nowMs: () => observeNowMs,
            sleepMs: (ms) => {
                observeNowMs += ms;
                return Promise.resolve();
            },
            sleepPrevent: false,
        });

        const loggedSamples = parseSoakLog(readFileSync(observeOutPath, 'utf8'));
        expect(loggedSamples).toHaveLength(3);
        expect(observeResult.exitCode).toBe(0);
        expect(observeResult.report.mode).toBe('observe-only');
        expect(observeResult.report.violations).toHaveLength(1);
        observeWorkspace.cleanup();
    });

    it('cleans up temporary workspace on both normal completion and cycle failure', async () => {
        const cleanWorkspace = createTempSoakWorkspace();
        writeFileSync(cleanWorkspace.projectPath, 'sdaw-bytes');
        expect(existsSync(cleanWorkspace.dir)).toBe(true);

        let cleanNow = 0;
        const cleanSession: SoakSessionAdapter = {
            engine: 'web',
            runCycle() {
                return Promise.resolve({
                    dropouts: 0,
                    clockAudioDriftMs: 0,
                    undoDurationMs: 5,
                    saveDurationMs: 15,
                    memory: { rssBytes: 100 * MIB, heapUsedBytes: 50 * MIB, heapTotalBytes: 80 * MIB },
                });
            },
            resetNewProject() {
                return Promise.resolve({ rssBytes: 100 * MIB, heapUsedBytes: 50 * MIB, heapTotalBytes: 80 * MIB });
            },
            dispose() {
                return Promise.resolve();
            },
        };

        await runSoak({
            session: cleanSession,
            durationMs: 60_000,
            maxSamples: 1,
            nowMs: () => cleanNow,
            sleepMs: (ms) => {
                cleanNow += ms;
                return Promise.resolve();
            },
            sleepPrevent: false,
            workspace: cleanWorkspace,
        });
        expect(existsSync(cleanWorkspace.dir)).toBe(false);

        const failingWorkspace = createTempSoakWorkspace();
        writeFileSync(failingWorkspace.projectPath, 'sdaw-bytes');
        expect(existsSync(failingWorkspace.dir)).toBe(true);

        let disposedOnFailure = false;
        const failingSession: SoakSessionAdapter = {
            engine: 'web',
            runCycle() {
                return Promise.reject(new Error('simulated cycle crash'));
            },
            resetNewProject() {
                return Promise.resolve({ rssBytes: 100 * MIB, heapUsedBytes: 50 * MIB, heapTotalBytes: 80 * MIB });
            },
            dispose() {
                disposedOnFailure = true;
                return Promise.resolve();
            },
        };

        await expect(
            runSoak({
                session: failingSession,
                durationMs: 60_000,
                sleepPrevent: false,
                workspace: failingWorkspace,
            })
        ).rejects.toThrow('simulated cycle crash');

        expect(disposedOnFailure).toBe(true);
        expect(existsSync(failingWorkspace.dir)).toBe(false);
    });
});

describe('sleep inhibitor and CLI argument parser', () => {
    it('spawns caffeinate on darwin, warns on linux, and skips when disabled', () => {
        const kill = vi.fn();
        const unref = vi.fn();
        const on = vi.fn();
        const mockChild: SpawnedSleepProcess = { kill, unref, on };
        const spawnMock = vi.fn<SleepInhibitorSpawn>(() => mockChild);

        const darwinHandle = startSleepInhibitor({
            enabled: true,
            platform: 'darwin',
            pid: 4242,
            spawnProcess: spawnMock,
        });

        expect(darwinHandle.active).toBe(true);
        expect(darwinHandle.warning).toBeNull();
        expect(spawnMock).toHaveBeenCalledWith('caffeinate', ['-i', '-w', '4242'], { stdio: 'ignore' });
        expect(unref).toHaveBeenCalledTimes(1);
        darwinHandle.stop();
        darwinHandle.stop();
        expect(kill).toHaveBeenCalledTimes(1);

        const linuxHandle = startSleepInhibitor({ enabled: true, platform: 'linux' });
        expect(linuxHandle.active).toBe(false);
        expect(linuxHandle.warning).toContain('linux');

        const disabledHandle = startSleepInhibitor({ enabled: false, platform: 'darwin' });
        expect(disabledHandle.active).toBe(false);
        expect(disabledHandle.warning).toBeNull();
    });

    it('parses run and analyze arguments and rejects invalid flags', () => {
        expect(parseSoakArgs(['run'])).toEqual({
            subcommand: 'run',
            engine: 'web',
            durationMinutes: 360,
            sampleIntervalSeconds: 60,
            resetIntervalMinutes: 15,
            tracks: 30,
            seed: 11028,
            playWindowMs: 500,
            recordSeconds: 10,
            outPath: null,
            observeOnly: false,
            sleepPrevent: true,
        });

        const parsedRun = parseSoakArgs([
            'run',
            '--engine',
            'native',
            '--duration-minutes',
            '360',
            '--observe-only',
            '--no-sleep-prevent',
            '--out',
            'soak.jsonl',
        ]);
        expect(parsedRun.subcommand).toBe('run');
        if (parsedRun.subcommand === 'run') {
            expect(parsedRun.engine).toBe('native');
            expect(parsedRun.durationMinutes).toBe(360);
            expect(parsedRun.observeOnly).toBe(true);
            expect(parsedRun.sleepPrevent).toBe(false);
            expect(parsedRun.outPath).toMatch(/soak\.jsonl$/);
        }

        const parsedAnalyze = parseSoakArgs(['analyze', '--in', 'soak.jsonl', '--observe-only']);
        expect(parsedAnalyze.subcommand).toBe('analyze');
        if (parsedAnalyze.subcommand === 'analyze') {
            expect(parsedAnalyze.inPath).toMatch(/soak\.jsonl$/);
            expect(parsedAnalyze.observeOnly).toBe(true);
        }

        expect(() => parseSoakArgs(['unknown'])).toThrow('Usage');
        expect(() => parseSoakArgs(['run', '--engine', 'invalid'])).toThrow('--engine');
        expect(() => parseSoakArgs(['analyze'])).toThrow('--in');
        expect(() => parseSoakArgs(['run', '--bogus', '1'])).toThrow("Unknown flag '--bogus'");
    });
});
