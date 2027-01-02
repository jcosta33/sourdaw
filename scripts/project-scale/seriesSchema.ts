import { type BlockLoadMetrics, type MemorySnapshot, type ScrollSmoothnessMetrics } from './metrics';

export const SCALE_SERIES_SCHEMA = 'sourdaw.project-scale-series/v1' as const;

const SAFE_MACHINE_ID_RE = /^[0-9a-zA-Z_-]+$/;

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

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeFinite(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isPositiveFinite(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function isSafeMachineId(value: unknown): value is string {
    return typeof value === 'string' && SAFE_MACHINE_ID_RE.test(value);
}

export function isMachineProfile(value: unknown): value is MachineProfile {
    if (!isRecord(value)) {
        return false;
    }
    const reasonValid = value.sharedMachineReason === null || typeof value.sharedMachineReason === 'string';
    return (
        isSafeMachineId(value.machineId) &&
        typeof value.os === 'string' &&
        typeof value.arch === 'string' &&
        typeof value.cpuModel === 'string' &&
        isPositiveFinite(value.cpuCores) &&
        isPositiveFinite(value.totalMemoryBytes) &&
        typeof value.sharedMachine === 'boolean' &&
        reasonValid
    );
}

function isScrollMetrics(value: unknown): value is ScrollSmoothnessMetrics {
    if (!isRecord(value) || typeof value.measured !== 'boolean') {
        return false;
    }
    if (!value.measured) {
        return typeof value.reason === 'string' && value.reason.length > 0;
    }
    return (
        isPositiveFinite(value.fps) &&
        isNonNegativeFinite(value.worstFrameMs) &&
        isNonNegativeFinite(value.droppedFrames) &&
        isPositiveFinite(value.totalFrames)
    );
}

function isNativeBufferMetric(value: unknown): value is ScaleNativeBufferMetric {
    if (!isRecord(value)) {
        return false;
    }
    return (
        isPositiveFinite(value.blockFrames) &&
        isPositiveFinite(value.sampleRate) &&
        isPositiveFinite(value.budgetMs) &&
        isNonNegativeFinite(value.maxBlockMs) &&
        isNonNegativeFinite(value.p95BlockMs) &&
        isNonNegativeFinite(value.meanBlockMs) &&
        isNonNegativeFinite(value.peakLoadRatio) &&
        isNonNegativeFinite(value.dropoutCount) &&
        isPositiveFinite(value.totalBlocks) &&
        isNonNegativeFinite(value.wallClockMs) &&
        isPositiveFinite(value.exportSpeedRatio)
    );
}

function isNativeSummary(value: unknown): value is ScaleNativeRunSummary {
    if (!isRecord(value)) {
        return false;
    }
    return (
        isNonNegativeFinite(value.admittedTracks) &&
        isNonNegativeFinite(value.refusedTracks) &&
        isPositiveFinite(value.maxEngineTracks) &&
        typeof value.engineCapacityExceeded === 'boolean' &&
        Array.isArray(value.bufferSizes) &&
        value.bufferSizes.every(isNativeBufferMetric)
    );
}

function hasValidCoreRecordFields(value: Record<string, unknown>): boolean {
    return (
        value.schemaVersion === SCALE_SERIES_SCHEMA &&
        typeof value.recordedAt === 'string' &&
        value.recordedAt.length > 0 &&
        isMachineProfile(value.machine) &&
        isPositiveFinite(value.trackCount) &&
        Number.isInteger(value.trackCount) &&
        isNonNegativeFinite(value.seed) &&
        isPositiveFinite(value.durationBeats) &&
        isPositiveFinite(value.durationSeconds) &&
        isPositiveFinite(value.sampleRate) &&
        isNonNegativeFinite(value.sdawBytes) &&
        isNonNegativeFinite(value.loadTimeMs)
    );
}

export function isScaleRunRecord(value: unknown): value is ScaleRunRecord {
    if (!isRecord(value) || !hasValidCoreRecordFields(value)) {
        return false;
    }
    if (!isRecord(value.memory)) {
        return false;
    }
    const memoryValid =
        isNonNegativeFinite(value.memory.rssBytes) &&
        isNonNegativeFinite(value.memory.heapUsedBytes) &&
        isNonNegativeFinite(value.memory.heapTotalBytes);
    if (!memoryValid || !isScrollMetrics(value.scroll)) {
        return false;
    }
    return value.native === undefined || isNativeSummary(value.native);
}

export function isMachineScaleSeries(value: unknown): value is MachineScaleSeries {
    return (
        isRecord(value) &&
        value.schemaVersion === SCALE_SERIES_SCHEMA &&
        isMachineProfile(value.machine) &&
        Array.isArray(value.entries) &&
        value.entries.every(isScaleRunRecord)
    );
}
