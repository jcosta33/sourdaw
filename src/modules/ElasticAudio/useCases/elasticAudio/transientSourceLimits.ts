export const MAX_SOURCE_SECONDS = 600;
/** Product detection admits two minutes of stereo 48 kHz. */
export const PRODUCT_MAX_CHANNEL_SAMPLES = 12_000_000;

type SourceFormat = { sampleRate: number; channelCount: number };

/** The longest source of this format that both the duration and the channel-sample limit admit. */
export function transientSourceLimitSeconds(
    { sampleRate, channelCount }: SourceFormat,
    maxSourceSeconds: number,
    maxChannelSamples: number
): number {
    return Math.min(maxSourceSeconds, maxChannelSamples / channelCount / sampleRate);
}

export function readProductTransientSourceLimitSeconds(format: SourceFormat): number {
    return transientSourceLimitSeconds(format, MAX_SOURCE_SECONDS, PRODUCT_MAX_CHANNEL_SAMPLES);
}
