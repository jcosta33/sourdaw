import { forwardedLiveHoldKey } from '../../repositories/webMidi/forwardedLiveHoldKey';
import { type ForwardedLiveHold } from '../../repositories/webMidi/forwardedLiveHoldState';
import { owedForwardedLiveReleaseState } from '../../repositories/webMidi/owedForwardedLiveReleaseState';

/**
 * Keep the release of `hold` owed until the engine takes it (#7685), and
 * answer whether it became owed now, so its caller reports it once. A release
 * already owed on that pedal or wheel stays as it is: it is the same message.
 */
export function oweForwardedLiveRelease(hold: ForwardedLiveHold): boolean {
    const key = forwardedLiveHoldKey(hold);
    if (owedForwardedLiveReleaseState.owed.has(key)) {
        return false;
    }
    owedForwardedLiveReleaseState.owed.set(key, hold);
    return true;
}
