import { trackStore } from '#/modules/Arrangement/stores';

import { releaseHoldsOnHostedSinkMove } from './releaseHoldsOnHostedSinkMove';
import { webMidiSubscriptionState } from './webMidiSubscriptionState';

/**
 * Watch the project's tracks for an edit that moves the hosted sink the live
 * input reaches. A change of the input target moves it too, through
 * `setMidiInputTrack`, which calls the same check.
 */
export function subscribeToHostedSinkMove(): void {
    if (webMidiSubscriptionState.disposeHostedSinkMoveSubscription) {
        return;
    }
    // Seed with the sink standing now, so the first change is a move from it.
    releaseHoldsOnHostedSinkMove();
    webMidiSubscriptionState.disposeHostedSinkMoveSubscription = trackStore.subscribe(() => {
        releaseHoldsOnHostedSinkMove();
    });
}
