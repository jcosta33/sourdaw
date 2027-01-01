import { computeRecoverableFrameCount, type RecoverableRecordingTake } from '../../models/RecordingRecovery';
import { WAV_HEADER_BYTES } from '../../models/RecordingWavLimits';

import { copyInterleavedFloat32Pcm } from './copyInterleavedFloat32Pcm';
import { recordingTempFilesBeingRead } from './recordingSession';
import { withRecordingTakeLockIfAvailable } from './withRecordingTakeLockIfAvailable';

const RECOVERY_PCM_READ_BYTES = 256 * 1024;

function isNotFoundError(error: unknown): boolean {
    if (error instanceof Error) {
        return error.name === 'NotFoundError';
    }
    if (typeof error === 'object' && error !== null) {
        return Reflect.get(error, 'name') === 'NotFoundError';
    }
    return false;
}

async function readTakePcm(
    root: FileSystemDirectoryHandle,
    take: RecoverableRecordingTake,
    context: AudioContext
): Promise<{ buffer: AudioBuffer; frameCount: number } | null> {
    let file: File;
    try {
        const handle = await root.getFileHandle(take.tempFile);
        file = await handle.getFile();
    } catch (error) {
        if (isNotFoundError(error)) {
            return null;
        }
        throw error;
    }

    const frameCount = computeRecoverableFrameCount(file.size, take.channelCount);
    if (frameCount === 0) {
        return null;
    }

    const frameBytes = take.channelCount * Float32Array.BYTES_PER_ELEMENT;
    const windowFrames = RECOVERY_PCM_READ_BYTES / frameBytes;
    const buffer = context.createBuffer(take.channelCount, frameCount, take.sampleRate);

    for (let frame = 0; frame < frameCount; frame += windowFrames) {
        const frames = Math.min(windowFrames, frameCount - frame);
        const start = WAV_HEADER_BYTES + frame * frameBytes;
        const byteLength = frames * frameBytes;
        const pcm = await file.slice(start, start + byteLength).arrayBuffer();
        if (pcm.byteLength !== byteLength) {
            throw new Error('Recovered recording PCM read returned an incomplete window');
        }
        copyInterleavedFloat32Pcm(buffer, pcm, frame, take.channelCount);
    }

    return { buffer, frameCount };
}

/**
 * Decode float32 PCM from a crashed recording's OPFS temp file in bounded
 * windows, rounding truncated trailing bytes down to whole frames.
 */
export async function readRecoveredRecordingPcm(
    take: RecoverableRecordingTake,
    context: AudioContext
): Promise<{ buffer: AudioBuffer; frameCount: number } | null> {
    if (recordingTempFilesBeingRead.has(take.tempFile)) {
        return null;
    }
    const storage: Partial<StorageManager> | undefined =
        typeof navigator === 'undefined' ? undefined : navigator.storage;
    if (!storage || typeof storage.getDirectory !== 'function') {
        return null;
    }
    const getDirectory = storage.getDirectory.bind(storage);

    const result = await withRecordingTakeLockIfAvailable(take.takeId, async () => {
        if (recordingTempFilesBeingRead.has(take.tempFile)) {
            return null;
        }
        recordingTempFilesBeingRead.add(take.tempFile);
        try {
            const root = await getDirectory();
            return await readTakePcm(root, take, context);
        } finally {
            recordingTempFilesBeingRead.delete(take.tempFile);
        }
    });

    if (!result.acquired) {
        return null;
    }
    return result.value;
}
