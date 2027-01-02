import { spawnSync } from 'node:child_process';

import { type ScaleNativeBufferMetric, type ScaleNativeRunSummary } from './seriesStore';

export type NativeBenchOptions = {
    trackCount: number;
    seed: number;
    bufferSizes: readonly number[];
    durationSeconds: number;
    sampleRate?: number;
    cwd?: string;
};

export type NativeScaleBenchResult = ScaleNativeRunSummary & {
    tracksRequested: number;
    seed: number;
    sampleRate: number;
    durationSeconds: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readFiniteNumber(obj: Record<string, unknown>, key: string): number {
    const value = obj[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`Invalid numeric field '${key}' in scale_bench output`);
    }
    return value;
}

function readBoolean(obj: Record<string, unknown>, key: string): boolean {
    const value = obj[key];
    if (typeof value !== 'boolean') {
        throw new Error(`Invalid boolean field '${key}' in scale_bench output`);
    }
    return value;
}

function parseBufferMetric(entry: unknown): ScaleNativeBufferMetric {
    if (!isRecord(entry)) {
        throw new Error('Invalid bufferSizes entry in scale_bench output');
    }
    return {
        blockFrames: readFiniteNumber(entry, 'blockFrames'),
        sampleRate: readFiniteNumber(entry, 'sampleRate'),
        budgetMs: readFiniteNumber(entry, 'budgetMs'),
        maxBlockMs: readFiniteNumber(entry, 'maxBlockMs'),
        p95BlockMs: readFiniteNumber(entry, 'p95BlockMs'),
        meanBlockMs: readFiniteNumber(entry, 'meanBlockMs'),
        peakLoadRatio: readFiniteNumber(entry, 'peakLoadRatio'),
        dropoutCount: readFiniteNumber(entry, 'dropoutCount'),
        totalBlocks: readFiniteNumber(entry, 'totalBlocks'),
        wallClockMs: readFiniteNumber(entry, 'wallClockMs'),
        exportSpeedRatio: readFiniteNumber(entry, 'exportSpeedRatio'),
    };
}

export function parseNativeScaleBenchJson(stdout: string): NativeScaleBenchResult {
    const parsed: unknown = JSON.parse(stdout);
    if (!isRecord(parsed)) {
        throw new Error('scale_bench output must be a JSON object');
    }
    const rawBufferSizes = parsed.bufferSizes;
    if (!Array.isArray(rawBufferSizes) || rawBufferSizes.length === 0) {
        throw new Error('scale_bench output missing non-empty bufferSizes array');
    }
    return {
        tracksRequested: readFiniteNumber(parsed, 'tracksRequested'),
        admittedTracks: readFiniteNumber(parsed, 'admittedTracks'),
        refusedTracks: readFiniteNumber(parsed, 'refusedTracks'),
        maxEngineTracks: readFiniteNumber(parsed, 'maxEngineTracks'),
        engineCapacityExceeded: readBoolean(parsed, 'engineCapacityExceeded'),
        seed: readFiniteNumber(parsed, 'seed'),
        sampleRate: readFiniteNumber(parsed, 'sampleRate'),
        durationSeconds: readFiniteNumber(parsed, 'durationSeconds'),
        bufferSizes: rawBufferSizes.map(parseBufferMetric),
    };
}

export function runNativeScaleBench(options: NativeBenchOptions): NativeScaleBenchResult {
    const sampleRate = options.sampleRate ?? 48_000;
    const args = [
        'run',
        '--release',
        '--package',
        'daw-engine',
        '--example',
        'scale_bench',
        '--',
        '--tracks',
        String(options.trackCount),
        '--seed',
        String(options.seed),
        '--buffer-sizes',
        options.bufferSizes.join(','),
        '--duration-seconds',
        String(options.durationSeconds),
        '--sample-rate',
        String(sampleRate),
    ];

    const result = spawnSync('cargo', args, {
        cwd: options.cwd ?? process.cwd(),
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
    });

    if (result.error !== undefined) {
        throw new Error(`Failed to spawn cargo scale_bench: ${result.error.message}`, { cause: result.error });
    }
    if (result.status !== 0) {
        throw new Error(
            `cargo scale_bench exited with status ${String(result.status)}: ${result.stderr.trim()}`
        );
    }

    return parseNativeScaleBenchJson(result.stdout);
}
