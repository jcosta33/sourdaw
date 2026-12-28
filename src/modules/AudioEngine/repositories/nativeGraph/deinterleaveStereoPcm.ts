/**
 * PCM shape conversion at the native-graph wire, outbound half.
 *
 * `render_graph_offline` answers interleaved stereo f32 **little-endian**
 * bytes — the encoding is the wire contract's (`graph.rs` encodes with
 * `f32::to_le_bytes`), so the read goes through a `DataView` with explicit
 * endianness rather than assuming the host's.
 */

const BYTES_PER_SAMPLE = 4;

export type PlanarStereo = Readonly<{
    left: Float32Array<ArrayBuffer>;
    right: Float32Array<ArrayBuffer>;
}>;

/**
 * The renderer's interleaved stereo f32 LE answer, back into the planar pair
 * every consumer of a render holds. Refuses a payload whose byte length is not
 * exactly `frames` stereo frames: a truncated response silently zero-padded
 * would read as a render that went quiet.
 */
export function deinterleaveStereoPcm(input: { bytes: Uint8Array; frames: number }): PlanarStereo {
    const { bytes, frames } = input;
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    deinterleaveStereoPcmInto({ bytes, frames, left, right });
    return { left, right };
}

/**
 * Write one interleaved stereo f32 LE reply straight into caller-owned planar
 * channels, at their front. The sectioned render reuses a bounded scratch
 * pair per section, so the only planar span it ever holds is one section.
 */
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
