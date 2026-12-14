import { WAV_HEADER_BYTES } from '../../models/RecordingWavLimits';

import { recordingTempFilesBeingRead, type RecordingSession } from './recordingSession';
import { removeRecordingTempFile } from './removeRecordingTempFile';

type RecordingFormat = { frameCount: number; sampleRate: number; channelCount: 1 | 2; prefixFrames?: number };
type BackingOwner = Pick<RecordingSession, 'tempFile'>;

const STOP_PCM_READ_BYTES = 256 * 1024;

/** Hold the finalized backing across each browser read and return PCM only to the same owner. */
export async function readRecordingPcm(
    owner: BackingOwner,
    format: RecordingFormat,
    context: AudioContext,
    ownsSession: () => boolean
): Promise<AudioBuffer | null> {
    const { tempFile } = owner;
    if (tempFile === null || recordingTempFilesBeingRead.has(tempFile) || !ownsSession()) {
        return null;
    }

    recordingTempFilesBeingRead.add(tempFile);
    try {
        return await readBacking(tempFile, format, context, ownsSession);
    } finally {
        recordingTempFilesBeingRead.delete(tempFile);
        if (!ownsSession()) {
            removeRecordingTempFile(owner);
        }
    }
}

async function readBacking(
    tempFile: string,
    { frameCount, sampleRate, channelCount, prefixFrames = frameCount }: RecordingFormat,
    context: AudioContext,
    ownsSession: () => boolean
): Promise<AudioBuffer | null> {
    if (!Number.isSafeInteger(prefixFrames) || prefixFrames < 0 || prefixFrames > frameCount) {
        throw new Error('Requested PCM is outside the finalized recording');
    }
    const root = await navigator.storage.getDirectory();
    if (!ownsSession()) {
        return null;
    }
    const handle = await root.getFileHandle(tempFile);
    if (!ownsSession()) {
        return null;
    }
    const file = await handle.getFile();
    if (!ownsSession()) {
        return null;
    }
    const frameBytes = channelCount * Float32Array.BYTES_PER_ELEMENT;
    assertBackingSize(file, frameCount, frameBytes);

    if (prefixFrames === 0) {
        return null;
    }
    const buffer = context.createBuffer(channelCount, prefixFrames, sampleRate);
    const windowFrames = STOP_PCM_READ_BYTES / frameBytes;
    for (let frame = 0; frame < prefixFrames; frame += windowFrames) {
        const frames = Math.min(windowFrames, prefixFrames - frame);
        const start = WAV_HEADER_BYTES + frame * frameBytes;
        const byteLength = frames * frameBytes;
        const pcm = await file.slice(start, start + byteLength).arrayBuffer();
        if (!ownsSession()) {
            return null;
        }
        if (pcm.byteLength !== byteLength) {
            throw new Error('Recording PCM read returned an incomplete window');
        }
        copyPcm(buffer, pcm, frame, channelCount);
    }
    return buffer;
}

function assertBackingSize(file: File, frameCount: number, frameBytes: number): void {
    if (file.size !== WAV_HEADER_BYTES + frameCount * frameBytes) {
        throw new Error('Finalized recording backing has an unexpected byte length');
    }
}

function copyPcm(buffer: AudioBuffer, pcm: ArrayBuffer, frame: number, channelCount: 1 | 2): void {
    if (channelCount === 1) {
        buffer.copyToChannel(new Float32Array(pcm), 0, frame);
        return;
    }
    const left = buffer.getChannelData(0);
    const right = buffer.getChannelData(1);
    const interleaved = new DataView(pcm);
    const bytesPerSample = Float32Array.BYTES_PER_ELEMENT;
    const bytesPerFrame = 2 * bytesPerSample;
    for (let index = 0; index < interleaved.byteLength / bytesPerFrame; index++) {
        const offset = index * bytesPerFrame;
        left[frame + index] = interleaved.getFloat32(offset, true);
        right[frame + index] = interleaved.getFloat32(offset + bytesPerSample, true);
    }
}
