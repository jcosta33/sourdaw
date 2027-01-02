import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, totalmem } from 'node:os';
import { join } from 'node:path';

import {
    isMachineScaleSeries,
    isSafeMachineId,
    isScaleRunRecord,
    SCALE_SERIES_SCHEMA,
    type MachineProfile,
    type MachineScaleSeries,
    type ScaleNativeBufferMetric,
    type ScaleNativeRunSummary,
    type ScaleRunRecord,
} from './seriesSchema';

export {
    isMachineScaleSeries,
    isScaleRunRecord,
    SCALE_SERIES_SCHEMA,
    type MachineProfile,
    type MachineScaleSeries,
    type ScaleNativeBufferMetric,
    type ScaleNativeRunSummary,
    type ScaleRunRecord,
};

const CI_ENV_KEYS = ['CI', 'GITHUB_ACTIONS', 'BUILDKITE', 'JENKINS_URL', 'CIRCLECI', 'GITLAB_CI'] as const;
const RELATIVE_EPSILON = 1e-12;

export type ScaleRegression = {
    metric: string;
    baseline: number;
    current: number;
    relativeChange: number;
    detail: string;
};

export type ScaleComparisonResult = {
    ok: boolean;
    status: 'pass' | 'regressed' | 'refused-cross-machine' | 'refused-mismatched-scenario';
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
    if (!isSafeMachineId(machineId)) {
        throw new Error(`Invalid machineId '${String(machineId)}'`);
    }
    return join(seriesDir, `${machineId}.json`);
}

function isErrnoWithCode(error: unknown, code: string): boolean {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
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
    if (parsed.machine.machineId !== machineId) {
        throw new Error(`Series file ${filePath} machineId mismatch: ${parsed.machine.machineId} !== ${machineId}`);
    }
    return parsed;
}

export function appendMachineSeriesEntry(
    seriesDir: string,
    record: ScaleRunRecord
): { filePath: string; series: MachineScaleSeries } {
    if (!isSafeMachineId(record.machine.machineId)) {
        throw new Error(`Invalid machineId '${String(record.machine.machineId)}'`);
    }
    mkdirSync(seriesDir, { recursive: true });
    const existing = readMachineSeries(seriesDir, record.machine.machineId);
    let series: MachineScaleSeries;
    if (existing) {
        series = {
            schemaVersion: SCALE_SERIES_SCHEMA,
            machine: record.machine,
            entries: [...existing.entries, record],
        };
    } else {
        series = {
            schemaVersion: SCALE_SERIES_SCHEMA,
            machine: record.machine,
            entries: [record],
        };
    }
    const filePath = seriesFilePath(seriesDir, record.machine.machineId);
    writeFileSync(filePath, `${JSON.stringify(series, null, 2)}\n`, 'utf8');
    return { filePath, series };
}

function assertNonNegativeFinite(value: number, label: string): void {
    if (!Number.isFinite(value) || value < 0) {
        throw new Error(`${label} must be finite and non-negative, received ${String(value)}`);
    }
}

function checkRelativeIncrease(
    regressions: ScaleRegression[],
    metric: string,
    baseline: number,
    current: number,
    tolerance: number
): void {
    assertNonNegativeFinite(baseline, `baseline ${metric}`);
    assertNonNegativeFinite(current, `current ${metric}`);
    if (baseline === 0) {
        if (current > 0) {
            regressions.push({
                metric,
                baseline,
                current,
                relativeChange: Number.POSITIVE_INFINITY,
                detail: `${metric} increased from 0 to ${String(current)}`,
            });
        }
        return;
    }
    const relativeChange = (current - baseline) / baseline;
    if (relativeChange > tolerance + RELATIVE_EPSILON) {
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
    assertNonNegativeFinite(baseline, `baseline ${metric}`);
    assertNonNegativeFinite(current, `current ${metric}`);
    if (baseline === 0) {
        return;
    }
    const relativeDrop = (baseline - current) / baseline;
    if (relativeDrop > tolerance + RELATIVE_EPSILON) {
        regressions.push({
            metric,
            baseline,
            current,
            relativeChange: -relativeDrop,
            detail: `${metric} dropped by ${(relativeDrop * 100).toFixed(1)}% (limit ${(tolerance * 100).toFixed(1)}%)`,
        });
    }
}

function compareNativeSummaries(
    regressions: ScaleRegression[],
    baseline: ScaleNativeRunSummary,
    current: ScaleNativeRunSummary,
    tolerance: number
): void {
    if (current.refusedTracks > baseline.refusedTracks) {
        regressions.push({
            metric: 'native.refusedTracks',
            baseline: baseline.refusedTracks,
            current: current.refusedTracks,
            relativeChange: current.refusedTracks - baseline.refusedTracks,
            detail: `native.refusedTracks increased from ${String(baseline.refusedTracks)} to ${String(current.refusedTracks)}`,
        });
    }
    if (!baseline.engineCapacityExceeded && current.engineCapacityExceeded) {
        regressions.push({
            metric: 'native.engineCapacityExceeded',
            baseline: 0,
            current: 1,
            relativeChange: 1,
            detail: 'native.engineCapacityExceeded flipped from false to true',
        });
    }
    const baselineByFrames = new Map<number, ScaleNativeBufferMetric>();
    for (const item of baseline.bufferSizes) {
        baselineByFrames.set(item.blockFrames, item);
    }
    for (const curItem of current.bufferSizes) {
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

    const sameScenario =
        baseline.trackCount === current.trackCount &&
        baseline.sampleRate === current.sampleRate &&
        baseline.durationSeconds === current.durationSeconds;
    if (!sameScenario) {
        return {
            ok: false,
            status: 'refused-mismatched-scenario',
            tolerance,
            baselineMachineId: baseline.machine.machineId,
            currentMachineId: current.machine.machineId,
            reason: `Mismatched scenario: trackCount/sampleRate/durationSeconds differ`,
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
        compareNativeSummaries(regressions, baseline.native, current.native, tolerance);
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
