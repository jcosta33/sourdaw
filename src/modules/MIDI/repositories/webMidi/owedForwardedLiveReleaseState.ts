import { type ForwardedLiveHold } from './forwardedLiveHoldState';

/**
 * The releases of forwarded holds the engine has not taken yet (#7685): a
 * value-0 pedal or a centred bend it refused, or that no session was armed to
 * carry, while the instrument still holds the pedal or the wheel. Keyed by
 * `forwardedLiveHoldKey`, like the holds themselves. `retrying` names the
 * entries whose resend is in flight, so a trigger that arrives meanwhile does
 * not send one twice.
 */
export const owedForwardedLiveReleaseState = {
    owed: new Map<string, ForwardedLiveHold>(),
    retrying: new Set<ForwardedLiveHold>(),
};
