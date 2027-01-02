import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, totalmem } from 'node:os';
import { join } from 'node:path';

import { type BlockLoadMetrics, type MemorySnapshot, type ScrollSmoothnessMetrics } from './metrics';

export const SCALE_SERIES_SCHEMA = 'sourdaw.project-scale-series/v1' as const;

const CI_ENV_KEYS = ['CI', 'GITHUB_ACTIONS', 'BUILDKITE', 'JENKINS_URL', 'CIRCLECI', 'GITLAB_CI'] as const;

export type MachineProfile = {
    machineId: string;
    os: string;
    arch: string;
    cpuModel: string;
    cpuCores: number;
    totalMemoryBytes: number;
    sharedMachine: boolean;
    sharedMachineReason: string | null;
};

export type ScaleNativeBufferMetric = BlockLoadMetrics & {
    wallClockMs: number;
    exportSpeedRatio: number;
};

export type ScaleNativeRunSummary = {
    admittedTracks: number;
    refusedTracks: number;
    maxEngineTracks: number;
    engineCapacityExceeded: boolean;
    bufferSizes: ScaleNativeBufferMetric[];
};

export type ScaleRunRecord = {
    schemaVersion: typeof SCALE_SERIES_SCHEMA;
    recordedAt: string;
    machine: MachineProfile;
    trackCount: number;
    seed: number;
    durationBeats: number;
    durationSeconds: number;
    sampleRate: number;
    sdawBytes: number;
    loadTimeMs: number;
    memory: MemorySnapshot;
    scroll: ScrollSmoothnessMetrics;
    native?: ScaleNativeRunSummary;
};

export type MachineScaleSeries = {
    schemaVersion: typeof SCALE_SERIES_SCHEMA;
    machine: MachineProfile;
    entries: ScaleRunRecord[];
};

export type ScaleRegression = {
    metric: string;
    baseline: number;
    current: number;
    relativeChange: number;
    detail: string;
};

export type ScaleComparisonResult = {
    ok: boolean;
    status: 'pass' | 'regressed' | 'refused-cross-machine';
    tolerance: number;
    baselineMachineId: string;
    currentMachineId: string;
    reason?: string;
    regressions: ScaleRegression[];
};

export type DetectMachineProfileOptions = {
    sharedMachineOverride?: boolean;
    env?: Readonly<Record<string, string | undefined>>;
};

function isTruthyEnvValue(value: string | undefined): boolean {
    if (value === undefined) {
        return false;
    }
    const normalized = value.trim().toLowerCase();
    return normalized.length > 0 && normalized !== 'false' && normalized !== '0';
}

export function detectMachineProfile(options?: DetectMachineProfileOptions): MachineProfile {
    const osName = platform();
    const cpuArch = arch();
    const cpuList = cpus();
    const cpuModel = cpuList[0]?.model.trim() || 'unknown';
    const cpuCores = cpuList.length;
    const totalMemoryBytes = totalmem();

    const fingerprint = `${osName}|${cpuArch}|${cpuModel}|${String(cpuCores)}|${String(totalMemoryBytes)}`;
    const machineId = createHash('sha256').update(fingerprint).digest('hex').slice(0, 16);

    let sharedMachine = false;
    let sharedMachineReason: string | null = null;
    if (options?.sharedMachineOverride !== undefined) {
        sharedMachine = options.sharedMachineOverride;
        sharedMachineReason = options.sharedMachineOverride ? 'explicit-override' : null;
    } else {
        const env = options?.env ?? process.env;
        for (const key of CI_ENV_KEYS) {
            if (isTruthyEnvValue(env[key])) {
                sharedMachine = true;
                sharedMachineReason = `ci-env:${key}`;
                break;
            }
        }
    }

    return {
        machineId,
        os: osName,
        arch: cpuArch,
        cpuModel,
        cpuCores,
        totalMemoryBytes,
        sharedMachine,
        sharedMachineReason,
    };
}

function seriesFilePath(seriesDir: string, machineId: string): string {
    return join(seriesDir, `${machineId}.json`);
}

function isErrnoWithCode(error: unknown, code: string): boolean {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isScaleRunRecord(value: unknown): value is ScaleRunRecord {
    return (
        isRecord(value) &&
        value.schemaVersion === SCALE_SERIES_SCHEMA &&
        isRecord(value.machine) &&
        typeof value.machine.machineId === 'string' &&
        typeof value.trackCount === 'number' &&
        typeof value.loadTimeMs === 'number' &&
        isRecord(value.memory) &&
        typeof value.memory.rssBytes === 'number' &&
        isRecord(value.scroll) &&
        typeof value.scroll.measured === 'boolean'
    );
}

export function isMachineScaleSeries(value: unknown): value is MachineScaleSeries {
    return (
        isRecord(value) &&
        value.schemaVersion === SCALE_SERIES_SCHEMA &&
        isRecord(value.machine) &&
        typeof value.machine.machineId === 'string' &&
        Array.isArray(value.entries) &&
        value.entries.every(isScaleRunRecord)
    );
}

export function readMachineSeries(seriesDir: string, machineId: string): MachineScaleSeries | null {
    const filePath = seriesFilePath(seriesDir, machineId);
    let raw: string;
    try {
        raw = readFileSync(filePath, 'utf8');
    } catch (error) {
        if (isErrnoWithCode(error, 'ENOENT')) {
            return null;
        }
        throw new Error(`Failed to read series file ${filePath}`, { cause: error });
    }

    const parsed: unknown = JSON.parse(raw);
    if (!isMachineScaleSeries(parsed)) {
        throw new Error(`Invalid project-scale series schema in ${filePath}`);
    }
    return parsed;
}

export function appendMachineSeriesEntry(
    seriesDir: string,
    record: ScaleRunRecord
): { filePath: string; series: MachineScaleSeries } {
    mkdirSync(seriesDir, { recursive: true });
    const existing = readMachineSeries(seriesDir, record.machine.machineId);
    const series: MachineScaleSeries = existing
        ? {
              schemaVersion: SCALE_SERIES_SCHEMA,
              machine: record.machine,
              entries: [...existing.entries, record],
          }
        : {
              schemaVersion: SCALE_SERIES_SCHEMA,
              machine: record.machine,
              entries: [record],
          };
    const filePath = seriesFilePath(seriesDir, record.machine.machineId);
    writeFileSync(filePath, `${JSON.stringify(series, null, 2)}\n`, 'utf8');
    return { filePath, series };
}

function checkRelativeIncrease(
    regressions: ScaleRegression[],
    metric: string,
    baseline: number,
    current: number,
    tolerance: number
): void {
    if (baseline <= 0) {
        return;
    }
    const relativeChange = (current - baseline) / baseline;
    if (relativeChange > tolerance) {
        regressions.push({
            metric,
            baseline,
            current,
            relativeChange,
            detail: `${metric} increased by ${(relativeChange * 100).toFixed(1)}% (limit ${(tolerance * 100).toFixed(1)}%)`,
        });
    }
}

function checkRelativeDrop(
    regressions: ScaleRegression[],
    metric: string,
    baseline: number,
    current: number,
    tolerance: number
): void {
    if (baseline <= 0) {
        return;
    }
    const relativeDrop = (baseline - current) / baseline;
    if (relativeDrop > tolerance) {
        regressions.push({
            metric,
            baseline,
            current,
            relativeChange: -relativeDrop,
            detail: `${metric} dropped by ${(relativeDrop * 100).toFixed(1)}% (limit ${(tolerance * 100).toFixed(1)}%)`,
        });
    }
}

export function compareScaleRuns(
    baseline: ScaleRunRecord,
    current: ScaleRunRecord,
    options?: { tolerance?: number }
): ScaleComparisonResult {
    const tolerance = options?.tolerance ?? 0.15;
    if (!Number.isFinite(tolerance) || tolerance <= 0 || tolerance > 1) {
        throw new Error(`tolerance must be in (0, 1], received ${String(tolerance)}`);
    }

    if (baseline.machine.machineId !== current.machine.machineId) {
        return {
            ok: false,
            status: 'refused-cross-machine',
            tolerance,
            baselineMachineId: baseline.machine.machineId,
            currentMachineId: current.machine.machineId,
            reason: `Cross-machine comparison refused (${baseline.machine.machineId} vs ${current.machine.machineId})`,
            regressions: [],
        };
    }

    const regressions: ScaleRegression[] = [];
    checkRelativeIncrease(regressions, 'loadTimeMs', baseline.loadTimeMs, current.loadTimeMs, tolerance);
    checkRelativeIncrease(regressions, 'memory.rssBytes', baseline.memory.rssBytes, current.memory.rssBytes, tolerance);

    if (baseline.scroll.measured && current.scroll.measured) {
        checkRelativeDrop(regressions, 'scroll.fps', baseline.scroll.fps, current.scroll.fps, tolerance);
    }

    if (baseline.native && current.native) {
        const baselineByFrames = new Map<number, ScaleNativeBufferMetric>();
        for (const item of baseline.native.bufferSizes) {
            baselineByFrames.set(item.blockFrames, item);
        }
        for (const curItem of current.native.bufferSizes) {
            const baseItem = baselineByFrames.get(curItem.blockFrames);
            if (!baseItem) {
                continue;
            }
            const prefix = `native.buffer[${String(curItem.blockFrames)}]`;
            checkRelativeIncrease(
                regressions,
                `${prefix}.peakLoadRatio`,
                baseItem.peakLoadRatio,
                curItem.peakLoadRatio,
                tolerance
            );
            checkRelativeDrop(
                regressions,
                `${prefix}.exportSpeedRatio`,
                baseItem.exportSpeedRatio,
                curItem.exportSpeedRatio,
                tolerance
            );
            if (curItem.dropoutCount > baseItem.dropoutCount) {
                regressions.push({
                    metric: `${prefix}.dropoutCount`,
                    baseline: baseItem.dropoutCount,
                    current: curItem.dropoutCount,
                    relativeChange: curItem.dropoutCount - baseItem.dropoutCount,
                    detail: `${prefix}.dropoutCount increased from ${String(baseItem.dropoutCount)} to ${String(curItem.dropoutCount)}`,
                });
            }
        }
    }

    return {
        ok: regressions.length === 0,
        status: regressions.length === 0 ? 'pass' : 'regressed',
        tolerance,
        baselineMachineId: baseline.machine.machineId,
        currentMachineId: current.machine.machineId,
        regressions,
    };
}
