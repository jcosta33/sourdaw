export type TransientSourceFormat = { sampleRate: number; channelCount: number };

/** The longest source of this format that both the duration and the channel-sample limit admit. */
export function transientSourceLimitSeconds(
    { sampleRate, channelCount }: TransientSourceFormat,
    maxSourceSeconds: number,
    maxChannelSamples: number
): number {
    return Math.min(maxSourceSeconds, maxChannelSamples / channelCount / sampleRate);
}
