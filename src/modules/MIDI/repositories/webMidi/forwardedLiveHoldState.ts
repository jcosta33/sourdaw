/** The message that lets go of a hold: a value-0 pedal, or a centred wheel. */
export type ForwardedLiveRelease =
    | Readonly<{ kind: 'control-change'; controller: number; value: 0 }>
    | Readonly<{ kind: 'pitch-bend'; value: number }>;

export type ForwardedLiveHold = Readonly<{
    trackId: string;
    deviceId: string;
    /** MIDI channel, `0` through `15`. */
    channel: number;
    release: ForwardedLiveRelease;
}>;

/**
 * What the input has forwarded to hosted instruments and the player has not
 * let go of yet, per device and channel (#7685): an engaged pedal (sustain 64,
 * sostenuto 66, una corda 67) and an off-centre wheel. The player's own lift or
 * recentre reaches the instrument only while input reaches it; when input stops
 * reaching a device it never arrives, so these are the ones to release. Keyed
 * by `forwardedLiveHoldKey`.
 */
export const forwardedLiveHoldState = new Map<string, ForwardedLiveHold>();
