import { MAX_MONO_FLOAT32_RIFF_SAMPLES, WAV_HEADER_BYTES } from './RecordingWavLimits';

export const RECORDING_TEMP_FILE_PREFIX = 'rec-tmp-';
export const RECORDING_TEMP_FILE_SUFFIX = '.pcm';
export const RECORDING_META_FILE_SUFFIX = '.meta.json';
export const RECORDING_LOCK_PREFIX = 'sourdaw:recording-take:';
export const RECORDING_ORPHAN_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;

export type RecordingTakeSource = 'arrangement' | 'loopStation';

export type RecordingStartRecoveryMetadata = {
    projectId: string | null;
    trackName: string | null;
    startBeat: number;
    latencySeconds: number;
    startedAtMs?: number;
};

export type RecordingTakeMetadata = {
    version: 1;
    takeId: string;
    tempFile: string;
    projectId: string | null;
    trackId: string;
    trackName: string | null;
    startBeat: number;
    sampleRate: number;
    channelCount: 1 | 2;
    latencySeconds: number;
    startedAtMs: number;
    source: RecordingTakeSource;
};

export type RecoverableRecordingTake = RecordingTakeMetadata & {
    frameCount: number;
    durationSeconds: number;
    byteLength: number;
};

const RECORDING_TEMP_FILE_PATTERN = /^rec-tmp-(.+)\.pcm$/;
const RECORDING_CRSWAP_FILE_PATTERN = /^rec-tmp-(.+)\.pcm\.crswap$/;
const RECORDING_META_FILE_PATTERN = /^rec-tmp-(.+)\.meta\.json$/;

export function recordingPcmFileName(takeId: string): string {
    return `${RECORDING_TEMP_FILE_PREFIX}${takeId}${RECORDING_TEMP_FILE_SUFFIX}`;
}

export function recordingMetaFileName(takeId: string): string {
    return `${RECORDING_TEMP_FILE_PREFIX}${takeId}${RECORDING_META_FILE_SUFFIX}`;
}

export function recordingLockName(takeId: string): string {
    return `${RECORDING_LOCK_PREFIX}${takeId}`;
}

export function parseRecordingTempId(fileName: string): string | null {
    return RECORDING_TEMP_FILE_PATTERN.exec(fileName)?.[1] ?? null;
}

export function parseRecordingCrswapId(fileName: string): string | null {
    return RECORDING_CRSWAP_FILE_PATTERN.exec(fileName)?.[1] ?? null;
}

export function parseRecordingMetaId(fileName: string): string | null {
    return RECORDING_META_FILE_PATTERN.exec(fileName)?.[1] ?? null;
}

export function computeRecoverableFrameCount(fileByteLength: number, channelCount: 1 | 2): number {
    if (!Number.isFinite(fileByteLength)) {
        return 0;
    }
    const pcmBytes = fileByteLength - WAV_HEADER_BYTES;
    if (pcmBytes <= 0) {
        return 0;
    }
    const frameBytes = channelCount * Float32Array.BYTES_PER_ELEMENT;
    const rawFrames = Math.floor(pcmBytes / frameBytes);
    const maxFrames = Math.floor(MAX_MONO_FLOAT32_RIFF_SAMPLES / channelCount);
    return Math.min(rawFrames, maxFrames);
}

export function isRecoverableTakeExpired(startedAtMs: number, nowMs: number): boolean {
    if (!Number.isFinite(startedAtMs) || !Number.isFinite(nowMs)) {
        return true;
    }
    return nowMs - startedAtMs >= RECORDING_ORPHAN_EXPIRY_MS;
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isNullableNonEmptyString(value: unknown): value is string | null {
    return value === null || isNonEmptyString(value);
}

function isNullableString(value: unknown): value is string | null {
    return value === null || typeof value === 'string';
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isChannelCount(value: unknown): value is 1 | 2 {
    return value === 1 || value === 2;
}

function isRecordingTakeSource(value: unknown): value is RecordingTakeSource {
    return value === 'arrangement' || value === 'loopStation';
}

function parseTakeIdentity(record: Record<string, unknown>) {
    const { version, takeId, tempFile, projectId, trackId, trackName } = record;
    if (version !== 1 || !isNonEmptyString(takeId) || tempFile !== recordingPcmFileName(takeId)) {
        return null;
    }
    if (!isNullableNonEmptyString(projectId) || !isNonEmptyString(trackId) || !isNullableString(trackName)) {
        return null;
    }
    return { version: 1 as const, takeId, tempFile, projectId, trackId, trackName };
}

function parseTakeAudioFormat(record: Record<string, unknown>) {
    const { sampleRate, channelCount } = record;
    if (!isFiniteNumber(sampleRate) || !Number.isInteger(sampleRate) || sampleRate <= 0) {
        return null;
    }
    if (!isChannelCount(channelCount)) {
        return null;
    }
    return { sampleRate, channelCount };
}

function parseTakeTiming(record: Record<string, unknown>) {
    const { startBeat, latencySeconds, startedAtMs, source } = record;
    if (!isFiniteNumber(startBeat) || !isFiniteNumber(latencySeconds) || latencySeconds < 0) {
        return null;
    }
    if (!isFiniteNumber(startedAtMs) || startedAtMs < 0 || !isRecordingTakeSource(source)) {
        return null;
    }
    return { startBeat, latencySeconds, startedAtMs, source };
}

/** Validate untrusted JSON metadata read from OPFS before admitting a take for recovery. */
export function parseRecordingTakeMetadata(raw: unknown): RecordingTakeMetadata | null {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        return null;
    }
    const record = raw as Record<string, unknown>;
    const identity = parseTakeIdentity(record);
    const format = parseTakeAudioFormat(record);
    const timing = parseTakeTiming(record);
    if (!identity || !format || !timing) {
        return null;
    }

    return {
        ...identity,
        ...format,
        ...timing,
    };
}
