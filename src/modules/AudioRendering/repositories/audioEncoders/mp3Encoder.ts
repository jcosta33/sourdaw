import { Mp3Encoder } from '@breezystack/lamejs';

import { type ExportAudioSource, type ExportByteWriter, type ExportEncodeResult } from '../../models/ExportAudioSource';

import { type PcmDitherOptions } from './convertFloatChannelsToPcm';
import { createMp3InfoFrame } from './createMp3InfoFrame';
import { createPcmBlockReader } from './createPcmBlockReader';

type Mp3StreamInput = {
    buffer: ExportAudioSource;
    bitRate: number;
    onProgress: ((frac: number) => void) | undefined;
    dither: PcmDitherOptions | undefined;
    writer: ExportByteWriter;
};

/** LAME retains its own bounded frame state; no whole-file PCM or packet list is held here. */
async function writeMp3Stream(input: Mp3StreamInput): Promise<ExportEncodeResult> {
    const { buffer, bitRate, onProgress, dither, writer } = input;
    const numChannels = buffer.numberOfChannels === 1 ? 1 : 2;
    const info = createMp3InfoFrame({
        sourceFrames: buffer.length,
        channels: numChannels,
        sampleRate: buffer.sampleRate,
        bitRateKbps: bitRate,
    });
    const encoder = new Mp3Encoder(numChannels, buffer.sampleRate, bitRate);
    const pcm = createPcmBlockReader({ source: buffer, bitDepth: 16, dither, channelLimit: 2 });
    let writtenBytes = 0;
    async function writeStream(bytes: Uint8Array): Promise<void> {
        if (bytes.length > 0) {
            writtenBytes += bytes.length;
            await writer.write(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        }
    }
    writer.checkCancelled?.();
    await writeStream(info.bytes);
    for (let start = 0; start < buffer.length; start += 1152) {
        writer.checkCancelled?.();
        const block = pcm.read(1152);
        const left = Int16Array.from(block.channels[0]!);
        const right = numChannels === 2 ? Int16Array.from(block.channels[1]!) : undefined;
        await writeStream(encoder.encodeBuffer(left, right));
        onProgress?.((start + block.length) / Math.max(1, buffer.length));
        if ((start + block.length) % (1152 * 64) === 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
    }
    writer.checkCancelled?.();
    await writeStream(encoder.flush());
    writer.checkCancelled?.();
    // A wrong tag makes a player cut audio, so a stream it does not describe must not be delivered.
    if (writtenBytes !== info.streamByteCount) {
        throw new Error(`MP3 encoder wrote ${writtenBytes} bytes where ${info.streamByteCount} were expected.`);
    }
    onProgress?.(1);
    return { overGain: pcm.gain };
}

export function audioBufferToMp3(
    buffer: ExportAudioSource,
    bitRate: number,
    onProgress: ((frac: number) => void) | undefined,
    dither: PcmDitherOptions | undefined,
    writer: ExportByteWriter
): Promise<ExportEncodeResult>;
export function audioBufferToMp3(
    buffer: ExportAudioSource,
    bitRate?: number,
    onProgress?: (frac: number) => void,
    dither?: PcmDitherOptions
): Promise<Uint8Array>;
export async function audioBufferToMp3(
    buffer: ExportAudioSource,
    bitRate = 128,
    onProgress?: (frac: number) => void,
    dither?: PcmDitherOptions,
    writer?: ExportByteWriter
): Promise<Uint8Array | ExportEncodeResult> {
    if (writer) {
        return writeMp3Stream({ buffer, bitRate, onProgress, dither, writer });
    }
    const chunks: Uint8Array[] = [];
    const collector: ExportByteWriter = {
        write: (bytes) => {
            chunks.push(bytes.slice());
            return Promise.resolve();
        },
    };
    await writeMp3Stream({ buffer, bitRate, onProgress, dither, writer: collector });
    const result = new Uint8Array(chunks.reduce((sum, bytes) => sum + bytes.length, 0));
    let offset = 0;
    for (const bytes of chunks) {
        result.set(bytes, offset);
        offset += bytes.length;
    }
    return result;
}
