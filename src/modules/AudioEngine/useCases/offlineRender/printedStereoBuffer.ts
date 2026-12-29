import { type PlanarStereo } from '../../repositories/nativeGraph/deinterleaveStereoPcm';

import { createPrintedStereoBuffer } from './createPrintedStereoBuffer';
import { scalePrintedChannel } from './scalePrintedChannel';

type PrintedStereoBufferOptions = Readonly<{ frameCount: number; sampleRate: number; masterGainValue: number }>;

/**
 * The native render's output as the export's buffer. The master level is the web path's
 * `masterGain` node, applied here in the one place the native render's output crosses back.
 */
export function printedStereoBuffer(
    { left, right }: PlanarStereo,
    { frameCount, sampleRate, masterGainValue }: PrintedStereoBufferOptions
): AudioBuffer {
    if (masterGainValue !== 1) {
        scalePrintedChannel(left, masterGainValue);
        scalePrintedChannel(right, masterGainValue);
    }
    const buffer = createPrintedStereoBuffer({ frameCount, sampleRate });
    buffer.copyToChannel(left, 0);
    buffer.copyToChannel(right, 1);
    return buffer;
}
