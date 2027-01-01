import { STEREO_CHANNEL_COUNT } from '../../models/ChannelLaw';

/** Allocate the export's destination buffer; the native backend fills it directly. */
export function createPrintedStereoBuffer(options: { frameCount: number; sampleRate: number }): AudioBuffer {
    return new AudioBuffer({
        length: options.frameCount,
        numberOfChannels: STEREO_CHANNEL_COUNT,
        sampleRate: options.sampleRate,
    });
}
