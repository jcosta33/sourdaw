import { logger } from '#/infra/logger/appLogger';

import { computeRecoverableFrameCount } from '../../models/RecordingRecovery';
import { WAV_HEADER_BYTES } from '../../models/RecordingWavLimits';

import { copyInterleavedFloat32Pcm } from './copyInterleavedFloat32Pcm';
import { readRecordingPcm } from './readRecordingPcm';
import { recordingTempFilesBeingRead, type RecordingSession } from './recordingSession';
import { removeRecordingTempFile } from './removeRecordingTempFile';

const PARTIAL_PCM_READ_BYTES = 256 * 1024;

type PartialRecordingFormat = {
    sampleRate: number;
    channelCount: 1 | 2;
    expectedFrameCount?: number;
    prefixFrames?: number;
    headerPatched: boolean;
};

type PartialBackingOwner = Pick<RecordingSession, 'tempFile' | 'releaseTakeLock'>;

function isNotFoundError(error: unknown): boolean {
    if (error instanceof Error) {
        return error.name === 'NotFoundError';
    }
    if (typeof error === 'object' && error !== null) {
        return Reflect.get(error, 'name') === 'NotFoundError';
    }
    return false;
}

function clampRecoverableFrames(
    fileSize: number,
    { channelCount, expectedFrameCount, prefixFrames }: PartialRecordingFormat
): number {
    let frameCount = computeRecoverableFrameCount(fileSize, channelCount);
    if (expectedFrameCount !== undefined) {
        frameCount = Math.min(frameCount, expectedFrameCount);
    }
    if (prefixFrames !== undefined) {
        frameCount = Math.min(frameCount, prefixFrames);
    }
    return Number.isSafeInteger(frameCount) && frameCount > 0 ? frameCount : 0;
}

async function openPartialTempFile(tempFile: string, ownsSession: () => boolean): Promise<File | null> {
    const storage: Partial<StorageManager> | undefined =
        typeof navigator === 'undefined' ? undefined : navigator.storage;
    if (!storage || typeof storage.getDirectory !== 'function') {
        return null;
    }
    const root = await storage.getDirectory();
    if (!ownsSession()) {
        return null;
    }
    try {
        const handle = await root.getFileHandle(tempFile);
        if (!ownsSession()) {
            return null;
        }
        const file = await handle.getFile();
        return ownsSession() ? file : null;
    } catch (error) {
        if (isNotFoundError(error)) {
            return null;
        }
        throw error;
    }
}

async function readRawPartialFrames(
    tempFile: string,
    format: PartialRecordingFormat,
    context: AudioContext,
    ownsSession: () => boolean
): Promise<{ buffer: AudioBuffer; frameCount: number } | null> {
    const file = await openPartialTempFile(tempFile, ownsSession);
    if (!file) {
        return null;
    }
    const frameCount = clampRecoverableFrames(file.size, format);
    if (frameCount <= 0) {
        return null;
    }
    const { sampleRate, channelCount } = format;
    const frameBytes = channelCount * Float32Array.BYTES_PER_ELEMENT;
    const windowFrames = PARTIAL_PCM_READ_BYTES / frameBytes;
    const buffer = context.createBuffer(channelCount, frameCount, sampleRate);
    for (let frame = 0; frame < frameCount; frame += windowFrames) {
        const frames = Math.min(windowFrames, frameCount - frame);
        const start = WAV_HEADER_BYTES + frame * frameBytes;
        const byteLength = frames * frameBytes;
        const pcm = await file.slice(start, start + byteLength).arrayBuffer();
        if (!ownsSession()) {
            return null;
        }
        if (pcm.byteLength !== byteLength) {
            throw new Error('Partial recording PCM read returned an incomplete window');
        }
        copyInterleavedFloat32Pcm(buffer, pcm, frame, channelCount);
    }
    return { buffer, frameCount };
}

function hasValidPartialReadRequest(
    tempFile: string | null,
    { sampleRate, expectedFrameCount, prefixFrames }: PartialRecordingFormat,
    ownsSession: () => boolean
): tempFile is string {
    return (
        tempFile !== null &&
        !recordingTempFilesBeingRead.has(tempFile) &&
        ownsSession() &&
        Number.isInteger(sampleRate) &&
        sampleRate > 0 &&
        expectedFrameCount !== 0 &&
        prefixFrames !== 0
    );
}

async function tryReadPatchedPartialWav({
    owner,
    tempFile,
    format,
    context,
    ownsSession,
}: {
    owner: PartialBackingOwner;
    tempFile: string;
    format: PartialRecordingFormat;
    context: AudioContext;
    ownsSession: () => boolean;
}): Promise<{ buffer: AudioBuffer; frameCount: number } | null> {
    const { sampleRate, channelCount, expectedFrameCount, prefixFrames, headerPatched } = format;
    if (!headerPatched || expectedFrameCount === undefined || expectedFrameCount <= 0) {
        return null;
    }
    try {
        const boundedPrefix =
            prefixFrames !== undefined ? Math.min(prefixFrames, expectedFrameCount) : expectedFrameCount;
        const buffer = await readRecordingPcm(
            owner,
            { frameCount: expectedFrameCount, sampleRate, channelCount, prefixFrames: boundedPrefix },
            context,
            ownsSession
        );
        if (buffer && buffer.length > 0 && ownsSession()) {
            return { buffer, frameCount: buffer.length };
        }
    } catch (error) {
        if (ownsSession()) {
            logger.debug(`Validated partial WAV read failed for ${tempFile}; falling back to raw PCM readback`, error);
        }
    }
    return null;
}

/**
 * Read valid float32 PCM frames from an active session's OPFS temp file without
 * re-acquiring the Web Lock, preferring the validated WAV reader when the
 * header was patched and falling back to frame-aligned raw readback otherwise.
 */
export async function readPartialRecordingPcm(
    owner: PartialBackingOwner,
    format: PartialRecordingFormat,
    context: AudioContext,
    ownsSession: () => boolean
): Promise<{ buffer: AudioBuffer; frameCount: number } | null> {
    const { tempFile } = owner;
    if (!hasValidPartialReadRequest(tempFile, format, ownsSession)) {
        return null;
    }

    const patched = await tryReadPatchedPartialWav({ owner, tempFile, format, context, ownsSession });
    if (patched !== null || !ownsSession() || recordingTempFilesBeingRead.has(tempFile)) {
        return patched;
    }

    recordingTempFilesBeingRead.add(tempFile);
    try {
        return await readRawPartialFrames(tempFile, format, context, ownsSession);
    } finally {
        recordingTempFilesBeingRead.delete(tempFile);
        if (!ownsSession()) {
            removeRecordingTempFile(owner);
        }
    }
}
