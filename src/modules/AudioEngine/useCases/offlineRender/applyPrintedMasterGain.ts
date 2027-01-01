import { scalePrintedChannel } from './scalePrintedChannel';

/** Apply the project master level to the destination, in place. */
export function applyPrintedMasterGain(buffer: AudioBuffer, masterGainValue: number): void {
    if (masterGainValue === 1) {
        return;
    }
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        scalePrintedChannel(buffer.getChannelData(channel), masterGainValue);
    }
}
