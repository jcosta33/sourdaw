/** Scale one printed PCM channel in place by the project master level. */
export function scalePrintedChannel(channel: Float32Array, gain: number): void {
    for (const [frame, sample] of channel.entries()) {
        channel[frame] = sample * gain;
    }
}
