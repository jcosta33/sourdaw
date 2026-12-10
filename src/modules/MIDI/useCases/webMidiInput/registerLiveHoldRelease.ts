import { setLiveHostedHoldReleaseListener } from '../../repositories/webMidi/setLiveHostedHoldReleaseListener';

import { releaseForwardedLiveHolds } from './releaseForwardedLiveHolds';

/** Let the input repositories release the held pedals and wheels when they reset or tear down the input. */
export function registerLiveHoldRelease(): () => void {
    return setLiveHostedHoldReleaseListener(releaseForwardedLiveHolds);
}
