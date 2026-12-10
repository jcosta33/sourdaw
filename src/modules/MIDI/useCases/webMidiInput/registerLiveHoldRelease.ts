import { setLiveHostedHoldReleaseListener } from '../../repositories/webMidi/setLiveHostedHoldReleaseListener';

import { releaseForwardedLiveHolds } from './releaseForwardedLiveHolds';
import { webMidiSubscriptionState } from './webMidiSubscriptionState';

/**
 * Let the input repositories release the held pedals and wheels when they
 * reset, unplug or tear down the input. Registered once with the other input
 * subscriptions and disposed with them.
 */
export function registerLiveHoldRelease(): void {
    if (webMidiSubscriptionState.disposeLiveHoldReleaseListener) {
        return;
    }
    webMidiSubscriptionState.disposeLiveHoldReleaseListener =
        setLiveHostedHoldReleaseListener(releaseForwardedLiveHolds);
}
