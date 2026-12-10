import { type ForwardedLiveHold } from './forwardedLiveHoldState';

function releasedControl(release: ForwardedLiveHold['release']): string {
    return release.kind === 'pitch-bend' ? 'bend' : `cc${release.controller}`;
}

export function forwardedLiveHoldKey(hold: ForwardedLiveHold): string {
    return `${hold.trackId}\u0000${hold.deviceId}\u0000${hold.channel}\u0000${releasedControl(hold.release)}`;
}
