import { createSha256Hasher } from './contentHash';
import { createCrc32 } from './crc32';
import {
    FLOAT32_WAV_HEADER_BYTES,
    WAV_DATA_TAG,
    WAV_FACT_TAG,
    WAV_FMT_TAG,
    WAV_MAX_CHANNELS,
    WAV_RIFF_TAG,
    WAV_WAVE_TAG,
    WAVE_FORMAT_IEEE_FLOAT,
    WavHeaderReader,
    type Float32WavHeader,
} from './float32WavHeader';

export { FLOAT32_WAV_HEADER_BYTES, type Float32WavHeader } from './float32WavHeader';

const DEFAULT_BLOCK_FRAMES = 16_384;
const MAX_BLOCK_BYTES = 512 * 1024;
const MAX_UINT32 = 0xffffffff;
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

export type Float32PcmSliceSource = {
    sampleRate: number;
    numberOfChannels: number;
    length: number;
    readChannelSlice: (channel: number, startFrame: number, frameCount: number) => Float32Array | Promise<Float32Array>;
};

export type Float32WavStreamSummary = {
    byteLength: number;
    crc32: number;
    sha256: string;
};

type CopyToChannelTarget = {
    copyToChannel: (source: Float32Array<ArrayBuffer>, channelNumber: number, bufferOffset?: number) => void;
};

export function computeFloat32WavByteLength(numberOfChannels: number, length: number): number {
    if (!Number.isInteger(numberOfChannels) || numberOfChannels < 1 || numberOfChannels > WAV_MAX_CHANNELS) {
        throw new Error(`Invalid WAV channel count: ${String(numberOfChannels)}`);
    }
    if (!Number.isSafeInteger(length) || length < 0) {
        throw new Error(`Invalid WAV frame length: ${String(length)}`);
    }
    const dataSize = length * numberOfChannels * Float32Array.BYTES_PER_ELEMENT;
    const totalBytes = FLOAT32_WAV_HEADER_BYTES + dataSize;
    if (!Number.isSafeInteger(totalBytes) || totalBytes > MAX_UINT32) {
        throw new Error(`WAV file exceeds 32-bit RIFF size limit: ${String(totalBytes)}`);
    }
    return totalBytes;
}

function buildFloat32WavHeader(source: Float32PcmSliceSource): Uint8Array<ArrayBuffer> {
    if (!Number.isFinite(source.sampleRate) || source.sampleRate <= 0 || !Number.isInteger(source.sampleRate)) {
        throw new Error(`Invalid WAV sample rate: ${String(source.sampleRate)}`);
    }
    const totalBytes = computeFloat32WavByteLength(source.numberOfChannels, source.length);
    const blockAlign = source.numberOfChannels * Float32Array.BYTES_PER_ELEMENT;
    const dataSize = source.length * blockAlign;
    const byteRate = source.sampleRate * blockAlign;
    if (!Number.isSafeInteger(byteRate) || byteRate > MAX_UINT32) {
        throw new Error(`WAV byte rate exceeds 32-bit limit: ${String(byteRate)}`);
    }

    const header = new Uint8Array(new ArrayBuffer(FLOAT32_WAV_HEADER_BYTES));
    const view = new DataView(header.buffer);
    view.setUint32(0, WAV_RIFF_TAG, true);
    view.setUint32(4, totalBytes - 8, true);
    view.setUint32(8, WAV_WAVE_TAG, true);
    view.setUint32(12, WAV_FMT_TAG, true);
    view.setUint32(16, 18, true);
    view.setUint16(20, WAVE_FORMAT_IEEE_FLOAT, true);
    view.setUint16(22, source.numberOfChannels, true);
    view.setUint32(24, source.sampleRate, true);
    view.setUint32(28, byteRate, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, 32, true);
    view.setUint16(36, 0, true);
    view.setUint32(38, WAV_FACT_TAG, true);
    view.setUint32(42, 4, true);
    view.setUint32(46, source.length, true);
    view.setUint32(50, WAV_DATA_TAG, true);
    view.setUint32(54, dataSize, true);
    return header;
}

async function fillInterleavedBlock(input: {
    block: Uint8Array<ArrayBuffer>;
    source: Float32PcmSliceSource;
    startFrame: number;
    frameCount: number;
    checkContinue?: () => void;
}): Promise<void> {
    const { block, source, startFrame, frameCount, checkContinue } = input;
    const channels = source.numberOfChannels;
    const interleaved = IS_LITTLE_ENDIAN ? new Float32Array(block.buffer) : null;
    const view = IS_LITTLE_ENDIAN ? null : new DataView(block.buffer);

    for (let channel = 0; channel < channels; channel += 1) {
        checkContinue?.();
        const slice = await source.readChannelSlice(channel, startFrame, frameCount);
        if (slice.length !== frameCount) {
            throw new Error(
                `WAV channel ${String(channel)} returned ${String(slice.length)} frames; expected ${String(frameCount)}`
            );
        }
        if (interleaved) {
            for (let frame = 0; frame < frameCount; frame += 1) {
                interleaved[frame * channels + channel] = slice[frame] ?? 0;
            }
        } else if (view) {
            for (let frame = 0; frame < frameCount; frame += 1) {
                view.setFloat32((frame * channels + channel) * 4, slice[frame] ?? 0, true);
            }
        }
    }
}

export async function streamFloat32Wav(
    source: Float32PcmSliceSource,
    onChunk: (chunk: Uint8Array<ArrayBuffer>) => void | Promise<void>,
    options: { blockFrames?: number; checkContinue?: () => void } = {}
): Promise<Float32WavStreamSummary> {
    const checkContinue = options.checkContinue;
    checkContinue?.();
    const header = buildFloat32WavHeader(source);
    const blockAlign = source.numberOfChannels * Float32Array.BYTES_PER_ELEMENT;
    const requestedBlockFrames = options.blockFrames ?? DEFAULT_BLOCK_FRAMES;
    if (!Number.isInteger(requestedBlockFrames) || requestedBlockFrames < 1) {
        throw new Error(`Invalid WAV blockFrames: ${String(requestedBlockFrames)}`);
    }
    const maxFramesForBudget = Math.max(1, Math.floor(MAX_BLOCK_BYTES / blockAlign));
    const blockFrames = Math.min(requestedBlockFrames, maxFramesForBudget);

    const crc = createCrc32();
    const sha = createSha256Hasher();
    let totalWritten = 0;

    async function emit(chunk: Uint8Array<ArrayBuffer>): Promise<void> {
        checkContinue?.();
        crc.update(chunk);
        sha.update(chunk);
        totalWritten += chunk.byteLength;
        await onChunk(chunk);
        checkContinue?.();
    }

    await emit(header);

    for (let startFrame = 0; startFrame < source.length; startFrame += blockFrames) {
        const frameCount = Math.min(blockFrames, source.length - startFrame);
        const block = new Uint8Array(new ArrayBuffer(frameCount * blockAlign));
        await fillInterleavedBlock({ block, source, startFrame, frameCount, checkContinue });
        await emit(block);
    }

    return { byteLength: totalWritten, crc32: crc.digest(), sha256: sha.digest() };
}

function deinterleaveFrames(input: {
    raw: Uint8Array;
    frameCount: number;
    channels: number;
    target: CopyToChannelTarget;
    startFrame: number;
}): void {
    const { raw, frameCount, channels, target, startFrame } = input;
    const blockAlign = channels * Float32Array.BYTES_PER_ELEMENT;
    let scratch: Float32Array | null = null;
    let view: DataView | null = null;
    if (IS_LITTLE_ENDIAN) {
        if ((raw.byteOffset & 3) === 0) {
            scratch = new Float32Array(raw.buffer, raw.byteOffset, frameCount * channels);
        } else {
            scratch = new Float32Array(raw.slice(0, frameCount * blockAlign).buffer);
        }
    } else {
        view = new DataView(raw.buffer, raw.byteOffset, frameCount * blockAlign);
    }

    for (let channel = 0; channel < channels; channel += 1) {
        const channelFrames = new Float32Array(new ArrayBuffer(frameCount * Float32Array.BYTES_PER_ELEMENT));
        if (scratch) {
            for (let frame = 0; frame < frameCount; frame += 1) {
                channelFrames[frame] = scratch[frame * channels + channel] ?? 0;
            }
        } else if (view) {
            for (let frame = 0; frame < frameCount; frame += 1) {
                channelFrames[frame] = view.getFloat32((frame * channels + channel) * 4, true);
            }
        }
        target.copyToChannel(channelFrames, channel, startFrame);
    }
}

export type Float32WavStreamDecoder<TBuffer extends CopyToChannelTarget> = {
    push: (chunk: Uint8Array) => void;
    finish: () => { buffer: TBuffer; header: Float32WavHeader };
};

export function createFloat32WavStreamDecoder<TBuffer extends CopyToChannelTarget>(
    createBuffer: (numberOfChannels: number, length: number, sampleRate: number) => TBuffer
): Float32WavStreamDecoder<TBuffer> {
    const reader = new WavHeaderReader();
    let buffer: TBuffer | null = null;
    let frameCursor = 0;
    let remainder = new Uint8Array(0);
    let remainderLength = 0;

    function ensureBuffer(): { target: TBuffer; header: Float32WavHeader; blockAlign: number } {
        const dataState = reader.dataState;
        if (!dataState) {
            throw new Error('WAV decoder header is not ready');
        }
        if (buffer === null) {
            buffer = createBuffer(
                dataState.header.numberOfChannels,
                dataState.header.length,
                dataState.header.sampleRate
            );
            remainder = new Uint8Array(dataState.blockAlign);
        }
        return { target: buffer, header: dataState.header, blockAlign: dataState.blockAlign };
    }

    return {
        push(chunk: Uint8Array): void {
            let cursor = reader.dataState ? 0 : reader.consume(chunk, 0);
            if (cursor >= chunk.byteLength) {
                return;
            }
            const { target, header, blockAlign } = ensureBuffer();
            reader.consumeDataBytes(chunk.byteLength - cursor);

            if (remainderLength > 0) {
                const take = Math.min(blockAlign - remainderLength, chunk.byteLength - cursor);
                remainder.set(chunk.subarray(cursor, cursor + take), remainderLength);
                remainderLength += take;
                cursor += take;
                if (remainderLength < blockAlign) {
                    return;
                }
                deinterleaveFrames({
                    raw: remainder,
                    frameCount: 1,
                    channels: header.numberOfChannels,
                    target,
                    startFrame: frameCursor,
                });
                frameCursor += 1;
                remainderLength = 0;
            }

            const completeFrames = Math.floor((chunk.byteLength - cursor) / blockAlign);
            if (completeFrames > 0) {
                const sliceBytes = completeFrames * blockAlign;
                deinterleaveFrames({
                    raw: chunk.subarray(cursor, cursor + sliceBytes),
                    frameCount: completeFrames,
                    channels: header.numberOfChannels,
                    target,
                    startFrame: frameCursor,
                });
                frameCursor += completeFrames;
                cursor += sliceBytes;
            }

            const tailBytes = chunk.byteLength - cursor;
            if (tailBytes > 0) {
                remainder.set(chunk.subarray(cursor), 0);
                remainderLength = tailBytes;
            }
        },
        finish(): { buffer: TBuffer; header: Float32WavHeader } {
            const header = reader.assertFinished();
            if (remainderLength !== 0 || frameCursor !== header.length || buffer === null) {
                throw new Error('Incomplete IEEE Float32 WAV sample stream');
            }
            return { buffer, header };
        },
    };
}

export type Float32WavChannelStreamDecoder = {
    push: (chunk: Uint8Array) => Promise<void>;
    finish: () => Promise<Float32WavHeader>;
};

const DEFAULT_CHANNEL_OUTPUT_BYTES = 256 * 1024;

async function emitSingleChannelFrames(input: {
    raw: Uint8Array;
    frameCount: number;
    channels: number;
    targetChannel: number;
    maxOutputBytes: number;
    write: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>;
}): Promise<void> {
    const { raw, frameCount, channels, targetChannel, maxOutputBytes, write } = input;
    const sampleOffset = targetChannel * Float32Array.BYTES_PER_ELEMENT;
    const blockAlign = channels * Float32Array.BYTES_PER_ELEMENT;
    const maxFramesPerWrite = maxOutputBytes / Float32Array.BYTES_PER_ELEMENT;

    for (let startFrame = 0; startFrame < frameCount; startFrame += maxFramesPerWrite) {
        const batchFrames = Math.min(maxFramesPerWrite, frameCount - startFrame);
        const out = new Uint8Array(new ArrayBuffer(batchFrames * Float32Array.BYTES_PER_ELEMENT));
        for (let frame = 0; frame < batchFrames; frame += 1) {
            const src = (startFrame + frame) * blockAlign + sampleOffset;
            const dst = frame * Float32Array.BYTES_PER_ELEMENT;
            out[dst] = raw[src] ?? 0;
            out[dst + 1] = raw[src + 1] ?? 0;
            out[dst + 2] = raw[src + 2] ?? 0;
            out[dst + 3] = raw[src + 3] ?? 0;
        }
        await write(out);
    }
}

async function consumeChannelPcmBytes(input: {
    chunk: Uint8Array;
    startCursor: number;
    header: Float32WavHeader;
    blockAlign: number;
    targetChannel: number;
    maxOutputBytes: number;
    remainder: Uint8Array;
    remainderLength: number;
    write: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>;
}): Promise<number> {
    const { chunk, header, blockAlign, targetChannel, maxOutputBytes, remainder, write } = input;
    let cursor = input.startCursor;
    let nextRemainderLength = input.remainderLength;

    if (nextRemainderLength > 0) {
        const take = Math.min(blockAlign - nextRemainderLength, chunk.byteLength - cursor);
        remainder.set(chunk.subarray(cursor, cursor + take), nextRemainderLength);
        nextRemainderLength += take;
        cursor += take;
        if (nextRemainderLength < blockAlign) {
            return nextRemainderLength;
        }
        await emitSingleChannelFrames({
            raw: remainder,
            frameCount: 1,
            channels: header.numberOfChannels,
            targetChannel,
            maxOutputBytes,
            write,
        });
    }

    const completeFrames = Math.floor((chunk.byteLength - cursor) / blockAlign);
    if (completeFrames > 0) {
        const sliceBytes = completeFrames * blockAlign;
        await emitSingleChannelFrames({
            raw: chunk.subarray(cursor, cursor + sliceBytes),
            frameCount: completeFrames,
            channels: header.numberOfChannels,
            targetChannel,
            maxOutputBytes,
            write,
        });
        cursor += sliceBytes;
    }

    const tailBytes = chunk.byteLength - cursor;
    if (tailBytes > 0) {
        remainder.set(chunk.subarray(cursor), 0);
        return tailBytes;
    }
    return 0;
}

export function createFloat32WavChannelStreamDecoder(
    targetChannel: number,
    write: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>,
    options: { maxOutputBytes?: number } = {}
): Float32WavChannelStreamDecoder {
    if (!Number.isInteger(targetChannel) || targetChannel < 0 || targetChannel >= WAV_MAX_CHANNELS) {
        throw new Error(`Invalid target WAV channel: ${String(targetChannel)}`);
    }
    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_CHANNEL_OUTPUT_BYTES;
    if (
        !Number.isInteger(maxOutputBytes) ||
        maxOutputBytes < Float32Array.BYTES_PER_ELEMENT ||
        maxOutputBytes % Float32Array.BYTES_PER_ELEMENT !== 0
    ) {
        throw new Error(`Invalid WAV channel maxOutputBytes: ${String(maxOutputBytes)}`);
    }
    const reader = new WavHeaderReader();
    let remainder = new Uint8Array(0);
    let remainderLength = 0;
    let validatedChannel = false;

    return {
        async push(chunk: Uint8Array): Promise<void> {
            const cursor = reader.dataState ? 0 : reader.consume(chunk, 0);
            if (!reader.dataState) {
                return;
            }
            const { header, blockAlign } = reader.dataState;
            if (!validatedChannel) {
                if (targetChannel >= header.numberOfChannels) {
                    throw new Error(
                        `Requested WAV channel ${String(targetChannel)} out of range for ${String(header.numberOfChannels)} channel(s)`
                    );
                }
                remainder = new Uint8Array(blockAlign);
                validatedChannel = true;
            }
            if (cursor >= chunk.byteLength) {
                return;
            }
            reader.consumeDataBytes(chunk.byteLength - cursor);
            remainderLength = await consumeChannelPcmBytes({
                chunk,
                startCursor: cursor,
                header,
                blockAlign,
                targetChannel,
                maxOutputBytes,
                remainder,
                remainderLength,
                write,
            });
        },
        finish(): Promise<Float32WavHeader> {
            try {
                const header = reader.assertFinished();
                if (remainderLength !== 0) {
                    throw new Error('Incomplete IEEE Float32 WAV channel stream');
                }
                return Promise.resolve(header);
            } catch (error) {
                return Promise.reject(error instanceof Error ? error : new Error(String(error)));
            }
        },
    };
}
