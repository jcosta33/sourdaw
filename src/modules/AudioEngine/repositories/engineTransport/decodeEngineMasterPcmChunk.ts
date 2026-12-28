export type EngineMasterPcmChunk = {
    frames: number;
    sampleRate: number;
};

/**
 * Decode one `engine_master_pcm_chunk` binary payload into caller-owned planar
 * stereo buffers, returning the frame count and native device sample rate.
 *
 * Wire layout (little-endian): 4-byte `frameCount`, 4-byte float32 `sampleRate`,
 * `frameCount` left floats, then `frameCount` right floats. `DataView` is used
 * instead of a `Float32Array` view so an unaligned `byteOffset` on an IPC view
 * never throws `RangeError`.
 *
 * Malformed payloads — fewer than 8 bytes, a non-finite / non-positive rate, or
 * a declared `frameCount` larger than the frame pairs present — return
 * `{ frames: 0, sampleRate: 0 }` and write nothing. Otherwise `frames` is
 * clamped to `maxFrames` and both output capacities; the right channel always
 * starts after the declared `frameCount` left samples on the wire.
 */
export function decodeEngineMasterPcmChunk(
    bytes: Uint8Array,
    maxFrames: number,
    leftOut: Float32Array,
    rightOut: Float32Array
): EngineMasterPcmChunk {
    if (bytes.byteLength < 8) {
        return { frames: 0, sampleRate: 0 };
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const headerFrames = view.getUint32(0, true);
    const sampleRate = view.getFloat32(4, true);
    const availableFrames = Math.floor((bytes.byteLength - 8) / 8);
    if (!Number.isFinite(sampleRate) || sampleRate <= 0 || headerFrames > availableFrames) {
        return { frames: 0, sampleRate: 0 };
    }

    const frames = Math.min(headerFrames, maxFrames, leftOut.length, rightOut.length);
    const rightOffset = 8 + headerFrames * 4;
    for (let index = 0; index < frames; index++) {
        leftOut[index] = view.getFloat32(8 + index * 4, true);
        rightOut[index] = view.getFloat32(rightOffset + index * 4, true);
    }
    return { frames, sampleRate };
}
