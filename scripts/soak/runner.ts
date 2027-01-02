import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { type MemorySnapshot } from '../project-scale/metrics';

import { analyzeSoakSamples, type SoakAnalysisReport, type SoakThresholds } from './analyze';
import {
    createTempSoakWorkspace,
    type SleepInhibitorHandle,
    startSleepInhibitor,
    type TempSoakWorkspace,
} from './runtimeGuards';
import {
    computeHourIndex,
    formatSoakSampleLine,
    readOpenFileDescriptorCount,
    SOAK_SCHEMA_VERSION,
    type SoakEngine,
    type SoakMinuteSample,
} from './telemetry';

export type SoakCycleOptions = {
    cycleIndex: number;
    playWindowMs: number;
    recordSeconds: number;
};

export type SoakCycleResult = {
    dropouts: number;
    clockAudioDriftMs: number;
    undoDurationMs: number;
    saveDurationMs: number;
    memory: MemorySnapshot;
};

export type SoakSessionAdapter = {
    engine: SoakEngine;
    runCycle: (options: SoakCycleOptions) => Promise<SoakCycleResult>;
    resetNewProject: () => Promise<MemorySnapshot>;
    dispose: () => Promise<void>;
};

export type SoakRunOptions = {
    session: SoakSessionAdapter;
    durationMs: number;
    sampleIntervalMs?: number;
    resetIntervalMs?: number;
    playWindowMs?: number;
    recordSeconds?: number;
    maxSamples?: number;
    outPath?: string;
    thresholds?: Partial<SoakThresholds>;
    observeOnly?: boolean;
    sleepPrevent?: boolean;
    nowMs?: () => number;
    sleepMs?: (ms: number) => Promise<void>;
    readOpenFiles?: () => number | null;
    workspace?: TempSoakWorkspace;
    sleepInhibitor?: SleepInhibitorHandle;
    onSample?: (sample: SoakMinuteSample) => void;
};

export type SoakRunResult = {
    samples: SoakMinuteSample[];
    report: SoakAnalysisReport;
    exitCode: number;
    outPath: string | null;
};

const DEFAULT_SAMPLE_INTERVAL_MS = 60_000;
const DEFAULT_RESET_INTERVAL_MS = 15 * 60_000;
const DEFAULT_PLAY_WINDOW_MS = 500;
const DEFAULT_RECORD_SECONDS = 10;

function assertPositiveFinite(value: number, label: string): void {
    if (!Number.isFinite(value) || value <= 0) {
        throw new Error(`${label} must be positive and finite, received ${String(value)}`);
    }
}

function defaultSleepMs(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

function prepareOutputFile(outPath: string | undefined): void {
    if (outPath === undefined) {
        return;
    }
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, '', 'utf8');
}

function appendSampleLine(outPath: string | undefined, sample: SoakMinuteSample): void {
    if (outPath === undefined) {
        return;
    }
    appendFileSync(outPath, `${formatSoakSampleLine(sample)}\n`, 'utf8');
}

function toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

async function runCleanup(
    session: SoakSessionAdapter,
    workspace: TempSoakWorkspace,
    sleepInhibitor: SleepInhibitorHandle
): Promise<void> {
    const failures: unknown[] = [];
    try {
        await session.dispose();
    } catch (error) {
        failures.push(error);
    }
    try {
        workspace.cleanup();
    } catch (error) {
        failures.push(error);
    }
    try {
        sleepInhibitor.stop();
    } catch (error) {
        failures.push(error);
    }
    if (failures.length === 1) {
        throw toError(failures[0]);
    }
    if (failures.length > 1) {
        throw new AggregateError(failures, 'Soak cleanup encountered multiple errors');
    }
}

export async function runSoak(options: SoakRunOptions): Promise<SoakRunResult> {
    if (!Number.isFinite(options.durationMs) || options.durationMs < 0) {
        throw new Error(`durationMs must be finite and non-negative, received ${String(options.durationMs)}`);
    }
    const sampleIntervalMs = options.sampleIntervalMs ?? DEFAULT_SAMPLE_INTERVAL_MS;
    const resetIntervalMs = options.resetIntervalMs ?? DEFAULT_RESET_INTERVAL_MS;
    const playWindowMs = options.playWindowMs ?? DEFAULT_PLAY_WINDOW_MS;
    const recordSeconds = options.recordSeconds ?? DEFAULT_RECORD_SECONDS;
    assertPositiveFinite(sampleIntervalMs, 'sampleIntervalMs');
    assertPositiveFinite(resetIntervalMs, 'resetIntervalMs');
    assertPositiveFinite(playWindowMs, 'playWindowMs');
    assertPositiveFinite(recordSeconds, 'recordSeconds');

    const nowMs = options.nowMs ?? (() => performance.now());
    const sleepMs = options.sleepMs ?? defaultSleepMs;
    const readOpenFiles = options.readOpenFiles ?? readOpenFileDescriptorCount;
    const workspace = options.workspace ?? createTempSoakWorkspace();
    const sleepInhibitor = options.sleepInhibitor ?? startSleepInhibitor({ enabled: options.sleepPrevent !== false });

    const samples: SoakMinuteSample[] = [];
    let aborted = false;
    const handleSignal = (): void => {
        aborted = true;
    };
    process.on('SIGINT', handleSignal);
    process.on('SIGTERM', handleSignal);

    let runError: Error | null = null;
    try {
        prepareOutputFile(options.outPath);
        const startMs = nowMs();
        let postResetMemory: MemorySnapshot | null = await options.session.resetNewProject();
        let lastResetElapsedMs = Math.max(0, nowMs() - startMs);
        let cycleCount = 0;

        while (!aborted) {
            const loopElapsedMs = Math.max(0, nowMs() - startMs);
            if (cycleCount > 0 && loopElapsedMs >= options.durationMs) {
                break;
            }
            if (options.maxSamples !== undefined && samples.length >= options.maxSamples) {
                break;
            }
            if (cycleCount > 0 && loopElapsedMs - lastResetElapsedMs >= resetIntervalMs) {
                postResetMemory = await options.session.resetNewProject();
                lastResetElapsedMs = Math.max(0, nowMs() - startMs);
            }

            const cycleResult = await options.session.runCycle({
                cycleIndex: cycleCount,
                playWindowMs,
                recordSeconds,
            });
            const sampleElapsedMs = Math.max(0, nowMs() - startMs);
            const afterNewProject = postResetMemory !== null;
            const recordedMemory = postResetMemory ?? cycleResult.memory;
            postResetMemory = null;

            const sample: SoakMinuteSample = {
                schemaVersion: SOAK_SCHEMA_VERSION,
                recordedAt: new Date().toISOString(),
                elapsedMs: sampleElapsedMs,
                hourIndex: computeHourIndex(sampleElapsedMs),
                engine: options.session.engine,
                cycleCount,
                memory: {
                    rssBytes: recordedMemory.rssBytes,
                    heapUsedBytes: recordedMemory.heapUsedBytes,
                    heapTotalBytes: recordedMemory.heapTotalBytes,
                    afterNewProject,
                },
                openFiles: readOpenFiles(),
                dropouts: cycleResult.dropouts,
                clockAudioDriftMs: cycleResult.clockAudioDriftMs,
                undoDurationMs: cycleResult.undoDurationMs,
                saveDurationMs: cycleResult.saveDurationMs,
            };
            samples.push(sample);
            appendSampleLine(options.outPath, sample);
            options.onSample?.(sample);
            cycleCount += 1;

            if (options.maxSamples !== undefined && samples.length >= options.maxSamples) {
                break;
            }
            if (aborted || sampleElapsedMs >= options.durationMs) {
                break;
            }
            const nextTargetMs = cycleCount * sampleIntervalMs;
            const sleepDurationMs = Math.min(options.durationMs - sampleElapsedMs, nextTargetMs - sampleElapsedMs);
            if (sleepDurationMs > 0) {
                await sleepMs(sleepDurationMs);
            }
        }
    } catch (error) {
        runError = toError(error);
    } finally {
        process.off('SIGINT', handleSignal);
        process.off('SIGTERM', handleSignal);
        try {
            await runCleanup(options.session, workspace, sleepInhibitor);
        } catch (cleanupError) {
            if (runError === null) {
                runError = toError(cleanupError);
            }
        }
    }

    if (runError !== null) {
        throw runError;
    }

    const report = analyzeSoakSamples(samples, {
        thresholds: options.thresholds,
        observeOnly: options.observeOnly,
    });
    if (sleepInhibitor.warning !== null) {
        report.warnings.push(sleepInhibitor.warning);
    }

    return {
        samples,
        report,
        exitCode: report.ok ? 0 : 1,
        outPath: options.outPath ?? null,
    };
}
