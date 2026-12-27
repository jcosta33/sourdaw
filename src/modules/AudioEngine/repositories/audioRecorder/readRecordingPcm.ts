import { WAV_HEADER_BYTES } from '../../models/RecordingWavLimits';

import { recordingTempFilesBeingRead, type RecordingSession } from './recordingSession';
import { removeRecordingTempFile } from './removeRecordingTempFile';

type RecordingFormat = { frameCount: number; sampleRate: number; channelCount: 1 | 2; prefixFrames?: number };
type BackingOwner = Pick<RecordingSession, 'tempFile'>;

const STOP_PCM_READ_BYTES = 256 * 1024;
const RIFF_HEADER_BYTES = 12;
const CHUNK_HEADER_BYTES = 8;
const TAG_RIFF = 0x52494646;
const TAG_WAVE = 0x57415645;
const TAG_FMT = 0x666d7420;
const TAG_FACT = 0x66616374;
const TAG_DATA = 0x64617461;
const WAVE_FORMAT_IEEE_FLOAT = 3;
const FLOAT32_BITS_PER_SAMPLE = 32;

type ExpectedWavFormat = {
    frameCount: number;
    sampleRate: number;
    channelCount: 1 | 2;
    frameBytes: number;
};

class HeaderReader {
    private bufferStart = 0;
    private buffer = new Uint8Array(0);

    constructor(
        private readonly file: File,
        private readonly ownsSession: () => boolean
    ) {}

    async read(start: number, length: number): Promise<DataView | null> {
        if (
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(length) ||
            start < 0 ||
            length < 0 ||
            start + length > this.file.size
        ) {
            throw new Error('Finalized recording WAV header extends beyond the backing file');
        }
        if (start < this.bufferStart || start + length > this.bufferStart + this.buffer.byteLength) {
            const readLength = Math.min(this.file.size - start, Math.max(length, WAV_HEADER_BYTES));
            const bytes = await this.file.slice(start, start + readLength).arrayBuffer();
            if (!this.ownsSession()) {
                return null;
            }
            if (bytes.byteLength !== readLength) {
                throw new Error('Recording WAV header read returned an incomplete slice');
            }
            this.bufferStart = start;
            this.buffer = new Uint8Array(bytes);
        }
        return new DataView(this.buffer.buffer, this.buffer.byteOffset + (start - this.bufferStart), length);
    }
}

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
    if (
        !Number.isSafeInteger(frameCount) ||
        frameCount < 0 ||
        !Number.isSafeInteger(prefixFrames) ||
        prefixFrames < 0 ||
        prefixFrames > frameCount
    ) {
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
    const dataOffset = await locateDataChunk(file, { frameCount, sampleRate, channelCount, frameBytes }, ownsSession);
    if (dataOffset === null || prefixFrames === 0) {
        return null;
    }

    const buffer = context.createBuffer(channelCount, prefixFrames, sampleRate);
    const windowFrames = STOP_PCM_READ_BYTES / frameBytes;
    for (let frame = 0; frame < prefixFrames; frame += windowFrames) {
        const frames = Math.min(windowFrames, prefixFrames - frame);
        const start = dataOffset + frame * frameBytes;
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

async function locateDataChunk(
    file: File,
    expected: ExpectedWavFormat,
    ownsSession: () => boolean
): Promise<number | null> {
    if (file.size < RIFF_HEADER_BYTES) {
        throw new Error('Finalized recording WAV is shorter than a RIFF header');
    }
    const reader = new HeaderReader(file, ownsSession);
    const riff = await reader.read(0, RIFF_HEADER_BYTES);
    if (riff === null) {
        return null;
    }
    validateRiffHeader(riff, file.size);

    let cursor = RIFF_HEADER_BYTES;
    let fmt: { size: number } | null = null;
    let factFrames: number | null = null;
    while (cursor < file.size) {
        if (cursor + CHUNK_HEADER_BYTES > file.size) {
            throw new Error('Finalized recording WAV contains a truncated chunk header');
        }
        const chunkHeader = await reader.read(cursor, CHUNK_HEADER_BYTES);
        if (chunkHeader === null) {
            return null;
        }
        const id = chunkHeader.getUint32(0, false);
        const size = chunkHeader.getUint32(4, true);
        const bodyStart = cursor + CHUNK_HEADER_BYTES;
        const bodyEnd = bodyStart + size;
        const nextCursor = bodyEnd + (size % 2);
        if (
            !Number.isSafeInteger(bodyEnd) ||
            !Number.isSafeInteger(nextCursor) ||
            bodyEnd > file.size ||
            nextCursor > file.size
        ) {
            throw new Error('Finalized recording WAV chunk extends beyond the backing file');
        }

        if (id === TAG_FMT) {
            if (fmt !== null) {
                throw new Error('Finalized recording WAV contains duplicate fmt chunks');
            }
            if (size !== 16 && size !== 18) {
                throw new Error('Finalized recording WAV has an unsupported fmt chunk size');
            }
            const body = await reader.read(bodyStart, size);
            if (body === null) {
                return null;
            }
            validateFmtChunk(body, size, expected);
            fmt = { size };
        } else if (id === TAG_FACT) {
            if (factFrames !== null) {
                throw new Error('Finalized recording WAV contains duplicate fact chunks');
            }
            if (size !== 4) {
                throw new Error('Finalized recording WAV has an unsupported fact chunk size');
            }
            const body = await reader.read(bodyStart, size);
            if (body === null) {
                return null;
            }
            factFrames = body.getUint32(0, true);
        } else if (id === TAG_DATA) {
            validateDataChunk({ fmt, factFrames, size, nextCursor, fileSize: file.size, expected });
            return bodyStart;
        }

        cursor = nextCursor;
    }
    throw new Error('Finalized recording WAV is missing its data chunk');
}

function validateRiffHeader(riff: DataView, fileSize: number): void {
    if (riff.getUint32(0, false) !== TAG_RIFF || riff.getUint32(8, false) !== TAG_WAVE) {
        throw new Error('Finalized recording WAV has an invalid RIFF/WAVE header');
    }
    const riffSize = riff.getUint32(4, true);
    if (riffSize < 4 || riffSize + 8 !== fileSize) {
        throw new Error('Finalized recording backing has an unexpected byte length');
    }
}

function validateFmtChunk(body: DataView, size: number, expected: ExpectedWavFormat): void {
    const formatTag = body.getUint16(0, true);
    const channelCount = body.getUint16(2, true);
    const sampleRate = body.getUint32(4, true);
    const byteRate = body.getUint32(8, true);
    const blockAlign = body.getUint16(12, true);
    const bitsPerSample = body.getUint16(14, true);
    if (
        formatTag !== WAVE_FORMAT_IEEE_FLOAT ||
        channelCount !== expected.channelCount ||
        sampleRate !== expected.sampleRate ||
        blockAlign !== expected.frameBytes ||
        byteRate !== expected.sampleRate * expected.frameBytes ||
        bitsPerSample !== FLOAT32_BITS_PER_SAMPLE
    ) {
        throw new Error('Finalized recording WAV format does not match capture metadata');
    }
    if (size === 18 && body.getUint16(16, true) !== 0) {
        throw new Error('Finalized recording WAV has an unsupported fmt extension size');
    }
}

function validateDataChunk(input: {
    fmt: { size: number } | null;
    factFrames: number | null;
    size: number;
    nextCursor: number;
    fileSize: number;
    expected: ExpectedWavFormat;
}): void {
    const { fmt, factFrames, size, nextCursor, fileSize, expected } = input;
    if (fmt === null) {
        throw new Error('Finalized recording WAV data chunk preceded its fmt chunk');
    }
    if (fmt.size === 18 && factFrames === null) {
        throw new Error('Finalized recording WAV extended float format is missing its fact chunk');
    }
    if (factFrames !== null && factFrames !== expected.frameCount) {
        throw new Error('Finalized recording WAV fact frame count does not match capture metadata');
    }
    if (size !== expected.frameCount * expected.frameBytes) {
        throw new Error('Finalized recording backing has an unexpected byte length');
    }
    if (nextCursor !== fileSize) {
        throw new Error('Finalized recording WAV contains trailing bytes after its data chunk');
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
