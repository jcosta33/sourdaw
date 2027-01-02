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

type ValidatedRunOptions = {
    sampleIntervalMs: number;
    resetIntervalMs: number;
    playWindowMs: number;
    recordSeconds: number;
};

type SoakLoopDeps = {
    nowMs: () => number;
    sleepMs: (ms: number) => Promise<void>;
    readOpenFiles: () => number | null;
    signalState: { aborted: boolean };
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

function validateRunOptions(options: SoakRunOptions): ValidatedRunOptions {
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
    return { sampleIntervalMs, resetIntervalMs, playWindowMs, recordSeconds };
}

export function sleepRealtimeMs(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        const onAbort = (): void => {
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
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

function buildSoakSample(input: {
    engine: SoakEngine;
    cycleCount: number;
    sampleElapsedMs: number;
    cycleResult: SoakCycleResult;
    postResetMemory: MemorySnapshot | null;
    openFiles: number | null;
}): SoakMinuteSample {
    const afterNewProject = input.postResetMemory !== null;
    const recordedMemory = input.postResetMemory ?? input.cycleResult.memory;
    return {
        schemaVersion: SOAK_SCHEMA_VERSION,
        recordedAt: new Date().toISOString(),
        elapsedMs: input.sampleElapsedMs,
        hourIndex: computeHourIndex(input.sampleElapsedMs),
        engine: input.engine,
        cycleCount: input.cycleCount,
        memory: {
            rssBytes: recordedMemory.rssBytes,
            heapUsedBytes: recordedMemory.heapUsedBytes,
            heapTotalBytes: recordedMemory.heapTotalBytes,
            afterNewProject,
        },
        openFiles: input.openFiles,
        dropouts: input.cycleResult.dropouts,
        clockAudioDriftMs: input.cycleResult.clockAudioDriftMs,
        undoDurationMs: input.cycleResult.undoDurationMs,
        saveDurationMs: input.cycleResult.saveDurationMs,
    };
}

async function executeSoakLoop(
    options: SoakRunOptions,
    resolved: ValidatedRunOptions,
    deps: SoakLoopDeps
): Promise<SoakMinuteSample[]> {
    const samples: SoakMinuteSample[] = [];
    prepareOutputFile(options.outPath);
    const startMs = deps.nowMs();
    let postResetMemory: MemorySnapshot | null = await options.session.resetNewProject();
    let lastResetElapsedMs = Math.max(0, deps.nowMs() - startMs);
    let cycleCount = 0;

    while (!deps.signalState.aborted) {
        const loopElapsedMs = Math.max(0, deps.nowMs() - startMs);
        const reachedDuration = cycleCount > 0 && loopElapsedMs >= options.durationMs;
        const reachedMax = options.maxSamples !== undefined && samples.length >= options.maxSamples;
        if (reachedDuration || reachedMax) {
            break;
        }
        if (cycleCount > 0 && loopElapsedMs - lastResetElapsedMs >= resolved.resetIntervalMs) {
            postResetMemory = await options.session.resetNewProject();
            lastResetElapsedMs = Math.max(0, deps.nowMs() - startMs);
        }

        const cycleResult = await options.session.runCycle({
            cycleIndex: cycleCount,
            playWindowMs: resolved.playWindowMs,
            recordSeconds: resolved.recordSeconds,
        });
        const sampleElapsedMs = Math.max(0, deps.nowMs() - startMs);
        const sample = buildSoakSample({
            engine: options.session.engine,
            cycleCount,
            sampleElapsedMs,
            cycleResult,
            postResetMemory,
            openFiles: deps.readOpenFiles(),
        });
        postResetMemory = null;
        samples.push(sample);
        appendSampleLine(options.outPath, sample);
        options.onSample?.(sample);
        cycleCount += 1;

        const doneSamples = options.maxSamples !== undefined && samples.length >= options.maxSamples;
        if (doneSamples || deps.signalState.aborted || sampleElapsedMs >= options.durationMs) {
            break;
        }
        const nextTargetMs = cycleCount * resolved.sampleIntervalMs;
        const sleepDurationMs = Math.min(options.durationMs - sampleElapsedMs, nextTargetMs - sampleElapsedMs);
        if (sleepDurationMs > 0) {
            await deps.sleepMs(sleepDurationMs);
        }
    }

    return samples;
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
    const resolved = validateRunOptions(options);
    const nowMs = options.nowMs ?? (() => performance.now());
    const readOpenFiles = options.readOpenFiles ?? readOpenFileDescriptorCount;
    const workspace = options.workspace ?? createTempSoakWorkspace();
    const sleepInhibitor = options.sleepInhibitor ?? startSleepInhibitor({ enabled: options.sleepPrevent !== false });
    const abortController = new AbortController();
    const signalState = { aborted: false };
    const sleepMs = options.sleepMs ?? ((ms: number) => sleepRealtimeMs(ms, abortController.signal));

    const handleSignal = (): void => {
        signalState.aborted = true;
        abortController.abort();
    };
    process.on('SIGINT', handleSignal);
    process.on('SIGTERM', handleSignal);

    let samples: SoakMinuteSample[] = [];
    let runError: Error | null = null;
    try {
        samples = await executeSoakLoop(options, resolved, { nowMs, sleepMs, readOpenFiles, signalState });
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

    const report = analyzeSoakSamples(samples, { thresholds: options.thresholds, observeOnly: options.observeOnly });
    if (sleepInhibitor.warning !== null) {
        report.warnings.push(sleepInhibitor.warning);
    }
    return { samples, report, exitCode: report.ok ? 0 : 1, outPath: options.outPath ?? null };
}
