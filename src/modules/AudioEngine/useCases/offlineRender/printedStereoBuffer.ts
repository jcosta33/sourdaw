import { STEREO_CHANNEL_COUNT } from '../../models/ChannelLaw';
import { type PlanarStereo } from '../../repositories/nativeGraph/deinterleaveStereoPcm';

type PrintedStereoBufferOptions = Readonly<{ frameCount: number; sampleRate: number; masterGainValue: number }>;

function scaleInPlace(channel: Float32Array, gain: number): void {
    for (const [frame, sample] of channel.entries()) {
        channel[frame] = sample * gain;
    }
}

/**
 * The native render's output as the export's buffer. The master level is the web path's
 * `masterGain` node, applied here in the one place the native render's output crosses back.
 */
export function printedStereoBuffer(
    { left, right }: PlanarStereo,
    { frameCount, sampleRate, masterGainValue }: PrintedStereoBufferOptions
): AudioBuffer {
    if (masterGainValue !== 1) {
        scaleInPlace(left, masterGainValue);
        scaleInPlace(right, masterGainValue);
    }
    const buffer = new AudioBuffer({ length: frameCount, numberOfChannels: STEREO_CHANNEL_COUNT, sampleRate });
    buffer.copyToChannel(left, 0);
    buffer.copyToChannel(right, 1);
    return buffer;
}
