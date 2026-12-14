/**
 * PCM shape conversion at the native-graph wire, inbound half.
 *
 * `register_timeline_sample` takes interleaved f32 **little-endian** bytes —
 * the byte order is part of the wire contract (`graph.rs` decodes with
 * `f32::from_le_bytes`), so the write goes through a `DataView` with explicit
 * endianness rather than assuming the host's.
 */

const BYTES_PER_SAMPLE = 4;

export type InterleavedPcm = Readonly<{
    channels: 1 | 2;
    frames: number;
    pcm: Uint8Array;
}>;

/**
 * An `AudioBuffer`'s material as the interleaved f32 LE payload the native
 * sample pool takes. Mono and stereo are the pool's whole vocabulary; anything
 * wider throws here, with the source's name, instead of crossing the wire to
 * be refused by a message that no longer knows which clip it was.
 */
export function interleaveAudioBufferPcm(input: {
    sourceId: string;
    buffer: AudioBuffer;
    window?: Readonly<{ start: number; end: number }>;
}): InterleavedPcm {
    const { sourceId, buffer, window } = input;
    if (buffer.numberOfChannels !== 1 && buffer.numberOfChannels !== 2) {
        throw new Error(
            `clip source "${sourceId}" carries ${String(buffer.numberOfChannels)} channels; ` +
                'the native sample pool takes mono or stereo'
        );
    }
    const channels = buffer.numberOfChannels;
    const frames = window ? window.end - window.start : buffer.length;
    const bytes = new Uint8Array(frames * channels * BYTES_PER_SAMPLE);
    const view = new DataView(bytes.buffer);
    const scratch = window ? new Float32Array(frames) : undefined;
    for (let channel = 0; channel < channels; channel++) {
        let samples;
        if (window && scratch) {
            buffer.copyFromChannel(scratch, channel, window.start);
            samples = scratch;
        } else {
            samples = buffer.getChannelData(channel);
        }
        for (let frame = 0; frame < frames; frame++) {
            view.setFloat32((frame * channels + channel) * BYTES_PER_SAMPLE, samples[frame] ?? 0, true);
        }
    }
    return { channels, frames, pcm: bytes };
}
