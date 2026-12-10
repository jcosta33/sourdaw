export type ForwardedLivePedal = Readonly<{
    trackId: string;
    deviceId: string;
    /** MIDI channel, `0` through `15`. */
    channel: number;
    /** The pedal's controller: sustain 64, sostenuto 66 or una corda 67. */
    controller: number;
}>;

/**
 * The engaged live pedals the input has forwarded to hosted instruments, per
 * device, channel and pedal (#7685). The engine holds a pedal the player
 * presses until the player's own lift reaches the same device; when input stops
 * reaching a device that lift never arrives, so these are the ones to release.
 * Keyed by `forwardedLivePedalKey`.
 */
export const forwardedLivePedalState = new Map<string, ForwardedLivePedal>();
