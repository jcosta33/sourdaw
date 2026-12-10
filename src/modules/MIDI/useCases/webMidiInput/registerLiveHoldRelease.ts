import { setInputResetListener } from '../../repositories/webMidi/setInputResetListener';

import { releaseForwardedLiveHolds } from './releaseForwardedLiveHolds';
import { webMidiSubscriptionState } from './webMidiSubscriptionState';

/**
 * Release the held pedals and wheels when the input repositories reset, unplug
 * or tear down the input. The listener slot holds one listener, so registering
 * again replaces it; the subscriptions' disposal removes it.
 */
export function registerLiveHoldRelease(): void {
    webMidiSubscriptionState.disposeLiveHoldReleaseListener = setInputResetListener(releaseForwardedLiveHolds);
}
