import { type ExportAudioSource, type ExportByteWriter, type ExportEncodeResult } from '../../models/ExportAudioSource';

import { type PcmDitherOptions } from './convertFloatChannelsToPcm';
import { createPcmBlockReader } from './createPcmBlockReader';
import { keepsOvers } from './keepsOvers';

function validateWavShape(buffer: ExportAudioSource, bitDepth: number, blockAlign: number, totalLength: number): void {
    if (
        ![16, 24, 32].includes(bitDepth) ||
        !Number.isSafeInteger(buffer.length) ||
        buffer.length < 0 ||
        !Number.isInteger(buffer.numberOfChannels) ||
        buffer.numberOfChannels < 1 ||
        blockAlign > 0xffff ||
        !Number.isInteger(buffer.sampleRate) ||
        buffer.sampleRate <= 0 ||
        buffer.sampleRate * blockAlign > 0xffffffff ||
        !Number.isSafeInteger(totalLength) ||
        totalLength - 8 > 0xffffffff
    ) {
        throw new Error('WAV export exceeds RIFF32 limits or has invalid PCM settings.');
    }
}

/**
 * Float is a non-PCM format, so its `fmt ` carries a zero cbSize and a `fact` chunk follows it.
 * An odd-sized `data` body takes one pad byte, which the RIFF size counts and the data size does not.
 */
function planWavLayout(bitDepth: 16 | 24 | 32, dataLength: number) {
    const fmtSize = bitDepth === 32 ? 18 : 16;
    const factChunkLength = bitDepth === 32 ? 12 : 0;
    // RIFF/WAVE (12), the `fmt ` chunk, the `fact` chunk and the `data` chunk header (8).
    const headerLength = 12 + 8 + fmtSize + factChunkLength + 8;
    const padLength = dataLength % 2;
    return { fmtSize, factChunkLength, headerLength, padLength, totalLength: headerLength + dataLength + padLength };
}

export function getWavByteLength(
    buffer: Pick<ExportAudioSource, 'length' | 'numberOfChannels'>,
    bitDepth: 16 | 24 | 32
): number {
    const dataLength = buffer.length * buffer.numberOfChannels * (bitDepth / 8);
    return planWavLayout(bitDepth, dataLength).totalLength;
}

function buildWavHeader(input: {
    bitDepth: 16 | 24 | 32;
    channels: number;
    sampleRate: number;
    frames: number;
    dataLength: number;
    layout: ReturnType<typeof planWavLayout>;
}): Uint8Array {
    const { bitDepth, channels, sampleRate, frames, dataLength, layout } = input;
    const blockAlign = (channels * bitDepth) / 8;
    const header = new Uint8Array(layout.headerLength);
    const view = new DataView(header.buffer);
    const text = (offset: number, value: string) => header.set(new TextEncoder().encode(value), offset);
    text(0, 'RIFF');
    view.setUint32(4, layout.totalLength - 8, true);
    text(8, 'WAVE');
    text(12, 'fmt ');
    view.setUint32(16, layout.fmtSize, true);
    view.setUint16(20, bitDepth === 32 ? 3 : 1, true);
    view.setUint16(22, channels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * blockAlign, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bitDepth, true);
    if (layout.factChunkLength > 0) {
        const factOffset = 20 + layout.fmtSize;
        text(factOffset, 'fact');
        view.setUint32(factOffset + 4, 4, true);
        view.setUint32(factOffset + 8, frames, true);
    }
    text(layout.headerLength - 8, 'data');
    view.setUint32(layout.headerLength - 4, dataLength, true);
    return header;
}

function packWavBlock(
    block: ReturnType<ReturnType<typeof createPcmBlockReader>['read']>,
    bitDepth: 16 | 24 | 32,
    blockAlign: number
): Uint8Array {
    const bytesPerSample = bitDepth / 8;
    const bytes = new Uint8Array(block.length * blockAlign);
    const view = new DataView(bytes.buffer);
    let offset = 0;
    for (let frame = 0; frame < block.length; frame++) {
        for (const channel of block.channels) {
            const value = channel[frame]!;
            if (bitDepth === 16) {
                view.setInt16(offset, value, true);
            } else if (bitDepth === 24) {
                bytes[offset] = value & 0xff;
                bytes[offset + 1] = (value >> 8) & 0xff;
                bytes[offset + 2] = (value >> 16) & 0xff;
            } else {
                view.setFloat32(offset, value, true);
            }
            offset += bytesPerSample;
        }
    }
    return bytes;
}

function joinChunks(chunks: readonly Uint8Array[], totalLength: number): ArrayBuffer {
    const result = new Uint8Array(totalLength);
    let offset = 0;
    for (const bytes of chunks) {
        result.set(bytes, offset);
        offset += bytes.length;
    }
    return result.buffer;
}

export function audioBufferToWav(
    buffer: ExportAudioSource,
    bitDepth: 16 | 24 | 32,
    onProgress: ((frac: number) => void) | undefined,
    dither: PcmDitherOptions | undefined,
    writer: ExportByteWriter
): Promise<ExportEncodeResult>;
export function audioBufferToWav(
    buffer: ExportAudioSource,
    bitDepth?: 16 | 24 | 32,
    onProgress?: (frac: number) => void,
    dither?: PcmDitherOptions
): Promise<ArrayBuffer>;
/** The product writer awaits every bounded PCM block; legacy callers may still collect one file. */
export async function audioBufferToWav(
    buffer: ExportAudioSource,
    bitDepth: 16 | 24 | 32 = 16,
    onProgress?: (frac: number) => void,
    dither?: PcmDitherOptions,
    writer?: ExportByteWriter
): Promise<ArrayBuffer | ExportEncodeResult> {
    const bytesPerSample = bitDepth / 8;
    const blockAlign = buffer.numberOfChannels * bytesPerSample;
    const dataLength = buffer.length * blockAlign;
    const layout = planWavLayout(bitDepth, dataLength);
    validateWavShape(buffer, bitDepth, blockAlign, layout.totalLength);
    const chunks: Uint8Array[] = [];
    const destination = writer ?? {
        write: (bytes: Uint8Array) => {
            chunks.push(bytes);
            return Promise.resolve();
        },
    };
    destination.checkCancelled?.();
    const header = buildWavHeader({
        bitDepth,
        channels: buffer.numberOfChannels,
        sampleRate: buffer.sampleRate,
        frames: buffer.length,
        dataLength,
        layout,
    });
    const pcm = createPcmBlockReader({ source: buffer, bitDepth, dither, keepOvers: keepsOvers(buffer, bitDepth) });
    await destination.write(header);
    for (let start = 0; start < buffer.length; start += 4096) {
        destination.checkCancelled?.();
        const block = pcm.read(4096);
        await destination.write(packWavBlock(block, bitDepth, blockAlign));
        onProgress?.((start + block.length) / Math.max(1, buffer.length));
        if ((start + block.length) % 32768 === 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
    }
    destination.checkCancelled?.();
    if (layout.padLength > 0) {
        await destination.write(new Uint8Array(layout.padLength));
        destination.checkCancelled?.();
    }
    onProgress?.(1);
    if (!writer) {
        return joinChunks(chunks, layout.totalLength);
    }
    return { overGain: pcm.gain };
}
