import { invokeForBinaryResponse } from '#/utils/desktopBridge';

import { decodeEngineMasterPcmChunk, type EngineMasterPcmChunk } from './decodeEngineMasterPcmChunk';

const MAX_READ_FRAMES = 8_192;
const HEADER_BYTES = 8;
const BYTES_PER_STEREO_FRAME = 8;

/**
 * Pull one chunk of non-shadowed native master PCM from the engine's SPSC tap.
 *
 * Bulk floats cross IPC as raw little-endian bytes, never a JSON array. The
 * native side caps a reply at `MAX_READ_FRAMES`; `maxBytes` is passed as a
 * defensive transport ceiling and the decoder still validates every field.
 */
export async function readEngineMasterPcm(
    maxFrames: number,
    leftOut: Float32Array,
    rightOut: Float32Array
): Promise<EngineMasterPcmChunk> {
    const requested = Math.max(1, Math.min(Math.floor(maxFrames), MAX_READ_FRAMES));
    const bytes = await invokeForBinaryResponse({
        command: 'engine_master_pcm_chunk',
        args: { maxFrames: requested, reset: false },
        maxBytes: HEADER_BYTES + requested * BYTES_PER_STEREO_FRAME,
    });
    return decodeEngineMasterPcmChunk(bytes, requested, leftOut, rightOut);
}
