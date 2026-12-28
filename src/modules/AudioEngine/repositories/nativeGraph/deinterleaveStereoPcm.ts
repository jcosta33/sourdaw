/**
 * PCM shape conversion at the native-graph wire, outbound half.
 *
 * `render_graph_offline` answers interleaved stereo f32 **little-endian**
 * bytes — the encoding is the wire contract's (`graph.rs` encodes with
 * `f32::to_le_bytes`), so the read goes through a `DataView` with explicit
 * endianness rather than assuming the host's.
 */

import { deinterleaveStereoPcmInto } from './deinterleaveStereoPcmInto';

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
