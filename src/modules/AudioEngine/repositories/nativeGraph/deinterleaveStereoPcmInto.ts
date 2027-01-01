/**
 * Write one interleaved stereo f32 LE reply straight into caller-owned planar
 * channels, at their front. The sectioned render reuses a bounded scratch
 * pair per section, so the only planar span it ever holds is one section.
 */

const BYTES_PER_SAMPLE = 4;

export function deinterleaveStereoPcmInto(input: {
    bytes: Uint8Array;
    frames: number;
    left: Float32Array;
    right: Float32Array;
}): void {
    const { bytes, frames, left, right } = input;
    const expected = frames * 2 * BYTES_PER_SAMPLE;
    if (bytes.byteLength !== expected) {
        throw new Error(
            `render_graph_offline answered ${String(bytes.byteLength)} bytes for ${String(frames)} frames; ` +
                `expected ${String(expected)}`
        );
    }
    if (left.length < frames || right.length < frames) {
        throw new Error(
            `cannot deinterleave ${String(frames)} frames into channels of ` +
                `${String(left.length)} and ${String(right.length)} frames`
        );
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let frame = 0; frame < frames; frame++) {
        left[frame] = view.getFloat32(frame * 2 * BYTES_PER_SAMPLE, true);
        right[frame] = view.getFloat32((frame * 2 + 1) * BYTES_PER_SAMPLE, true);
    }
}
