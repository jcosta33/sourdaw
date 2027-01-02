import { readdirSync } from 'node:fs';

export const SOAK_SCHEMA_VERSION = 1 as const;

export type SoakEngine = 'web' | 'native';

export type SoakMemorySample = {
    rssBytes: number;
    heapUsedBytes: number;
    heapTotalBytes: number;
    afterNewProject: boolean;
};

export type SoakMinuteSample = {
    schemaVersion: typeof SOAK_SCHEMA_VERSION;
    recordedAt: string;
    elapsedMs: number;
    hourIndex: number;
    engine: SoakEngine;
    cycleCount: number;
    memory: SoakMemorySample;
    openFiles: number | null;
    dropouts: number;
    clockAudioDriftMs: number;
    undoDurationMs: number;
    saveDurationMs: number;
};

const MS_PER_HOUR = 3_600_000;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readFiniteNumber(obj: Record<string, unknown>, field: string, lineNumber: number): number {
    const value = obj[field];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`Line ${String(lineNumber)}: field "${field}" must be a finite number`);
    }
    return value;
}

function readNonNegativeFinite(obj: Record<string, unknown>, field: string, lineNumber: number): number {
    const value = readFiniteNumber(obj, field, lineNumber);
    if (value < 0) {
        throw new Error(`Line ${String(lineNumber)}: field "${field}" must be non-negative`);
    }
    return value;
}

function readNonNegativeInteger(obj: Record<string, unknown>, field: string, lineNumber: number): number {
    const value = readNonNegativeFinite(obj, field, lineNumber);
    if (!Number.isSafeInteger(value)) {
        throw new Error(`Line ${String(lineNumber)}: field "${field}" must be a safe integer`);
    }
    return value;
}

function parseMemorySample(raw: unknown, lineNumber: number): SoakMemorySample {
    if (!isRecord(raw)) {
        throw new Error(`Line ${String(lineNumber)}: field "memory" must be an object`);
    }
    const afterNewProject = raw.afterNewProject;
    if (typeof afterNewProject !== 'boolean') {
        throw new TypeError(`Line ${String(lineNumber)}: field "memory.afterNewProject" must be a boolean`);
    }
    return {
        rssBytes: readNonNegativeFinite(raw, 'rssBytes', lineNumber),
        heapUsedBytes: readNonNegativeFinite(raw, 'heapUsedBytes', lineNumber),
        heapTotalBytes: readNonNegativeFinite(raw, 'heapTotalBytes', lineNumber),
        afterNewProject,
    };
}

function parseRecordedAt(obj: Record<string, unknown>, lineNumber: number): string {
    const value = obj.recordedAt;
    if (typeof value !== 'string' || value.trim().length === 0 || !Number.isFinite(Date.parse(value))) {
        throw new Error(`Line ${String(lineNumber)}: field "recordedAt" must be a valid timestamp string`);
    }
    return value;
}

function parseEngine(obj: Record<string, unknown>, lineNumber: number): SoakEngine {
    const value = obj.engine;
    if (value !== 'web' && value !== 'native') {
        throw new Error(`Line ${String(lineNumber)}: field "engine" must be "web" or "native"`);
    }
    return value;
}

function parseOpenFiles(obj: Record<string, unknown>, lineNumber: number): number | null {
    const value = obj.openFiles;
    if (value === null) {
        return null;
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new Error(`Line ${String(lineNumber)}: field "openFiles" must be null or a non-negative integer`);
    }
    return value;
}

export function computeHourIndex(elapsedMs: number): number {
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
        throw new Error(`elapsedMs must be finite and non-negative, received ${String(elapsedMs)}`);
    }
    return Math.floor(elapsedMs / MS_PER_HOUR) + 1;
}

export function formatSoakSampleLine(sample: SoakMinuteSample): string {
    return JSON.stringify(sample);
}

export function parseSoakSampleLine(line: string, lineNumber: number): SoakMinuteSample {
    let parsed: unknown;
    try {
        parsed = JSON.parse(line);
    } catch (error) {
        throw new Error(`Line ${String(lineNumber)}: invalid JSON`, { cause: error });
    }
    if (!isRecord(parsed)) {
        throw new Error(`Line ${String(lineNumber)}: sample record must be a JSON object`);
    }
    if (parsed.schemaVersion !== SOAK_SCHEMA_VERSION) {
        throw new Error(
            `Line ${String(lineNumber)}: unsupported schemaVersion ${String(parsed.schemaVersion)}`
        );
    }
    const hourIndex = readNonNegativeInteger(parsed, 'hourIndex', lineNumber);
    if (hourIndex < 1) {
        throw new Error(`Line ${String(lineNumber)}: field "hourIndex" must be >= 1`);
    }
    return {
        schemaVersion: SOAK_SCHEMA_VERSION,
        recordedAt: parseRecordedAt(parsed, lineNumber),
        elapsedMs: readNonNegativeFinite(parsed, 'elapsedMs', lineNumber),
        hourIndex,
        engine: parseEngine(parsed, lineNumber),
        cycleCount: readNonNegativeInteger(parsed, 'cycleCount', lineNumber),
        memory: parseMemorySample(parsed.memory, lineNumber),
        openFiles: parseOpenFiles(parsed, lineNumber),
        dropouts: readNonNegativeInteger(parsed, 'dropouts', lineNumber),
        clockAudioDriftMs: readFiniteNumber(parsed, 'clockAudioDriftMs', lineNumber),
        undoDurationMs: readNonNegativeFinite(parsed, 'undoDurationMs', lineNumber),
        saveDurationMs: readNonNegativeFinite(parsed, 'saveDurationMs', lineNumber),
    };
}

export function parseSoakLog(content: string): SoakMinuteSample[] {
    const lines = content.split(/\r?\n/);
    const samples: SoakMinuteSample[] = [];
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        if (line === undefined || line.trim().length === 0) {
            continue;
        }
        samples.push(parseSoakSampleLine(line, index + 1));
    }
    return samples;
}

export function readOpenFileDescriptorCount(
    fsReaddir: (path: string) => string[] = readdirSync,
    currentPlatform: NodeJS.Platform = process.platform
): number | null {
    let fdDir: string | null = null;
    if (currentPlatform === 'darwin' || currentPlatform === 'freebsd') {
        fdDir = '/dev/fd';
    } else if (currentPlatform === 'linux') {
        fdDir = '/proc/self/fd';
    }
    if (fdDir === null) {
        return null;
    }
    try {
        return fsReaddir(fdDir).length;
    } catch {
        return null;
    }
}
