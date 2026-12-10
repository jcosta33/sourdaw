/**
 * The use case layer's answer to input that stops reaching hosted devices
 * (#7685): a repository that resets the input cannot import the use case that
 * releases the pedals and wheels held there, so the use case registers itself here.
 */
export const liveHostedHoldReleaseState: { listener: (() => void) | null } = { listener: null };
