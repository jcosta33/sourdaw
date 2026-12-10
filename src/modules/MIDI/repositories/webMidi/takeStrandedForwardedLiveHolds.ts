import { forwardedLiveHoldKey } from './forwardedLiveHoldKey';
import { forwardedLiveHoldState, type ForwardedLiveHold } from './forwardedLiveHoldState';

/**
 * Remove and return the holds recorded for a track on any device other than
 * the one its input now reaches (#7685), or on every device when it reaches
 * none. Their release can no longer arrive there.
 */
export function takeStrandedForwardedLiveHolds(
    target: Readonly<{ trackId: string; deviceId: string | null }>
): ForwardedLiveHold[] {
    const stranded = [...forwardedLiveHoldState.values()].filter(
        (hold) => hold.trackId === target.trackId && hold.deviceId !== target.deviceId
    );
    for (const hold of stranded) {
        forwardedLiveHoldState.delete(forwardedLiveHoldKey(hold));
    }
    return stranded;
}
