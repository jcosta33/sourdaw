import { STEREO_CHANNEL_COUNT } from '../../models/ChannelLaw';
import { type PlanarStereo } from '../../repositories/nativeGraph/deinterleaveStereoPcm';

type PrintedStereoBufferOptions = Readonly<{ frameCount: number; sampleRate: number; masterGainValue: number }>;

function scaleInPlace(channel: Float32Array, gain: number): void {
    for (const [frame, sample] of channel.entries()) {
        channel[frame] = sample * gain;
    }
}

/** Allocate the export's destination buffer; the native backend fills it directly. */
export function createPrintedStereoBuffer(options: { frameCount: number; sampleRate: number }): AudioBuffer {
    return new AudioBuffer({
        length: options.frameCount,
        numberOfChannels: STEREO_CHANNEL_COUNT,
        sampleRate: options.sampleRate,
    });
}

/** Apply the project master level to the destination, in place. */
export function applyPrintedMasterGain(buffer: AudioBuffer, masterGainValue: number): void {
    if (masterGainValue === 1) {
        return;
    }
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        scaleInPlace(buffer.getChannelData(channel), masterGainValue);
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
    const buffer = createPrintedStereoBuffer({ frameCount, sampleRate });
    buffer.copyToChannel(left, 0);
    buffer.copyToChannel(right, 1);
    return buffer;
}
