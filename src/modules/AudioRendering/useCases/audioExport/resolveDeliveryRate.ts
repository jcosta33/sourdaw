// The Opus encoder only accepts 48 kHz input; other formats keep the target's rate.
const OPUS_SAMPLE_RATE = 48000;

/** The rate one format of a target is written at. */
export function resolveDeliveryRate(format: string, targetSampleRate: number): number {
    return format === 'opus' ? OPUS_SAMPLE_RATE : targetSampleRate;
}
