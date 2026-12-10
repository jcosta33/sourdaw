import { inject } from '#/infra/di/inject';
import { trackStore } from '#/modules/Arrangement/stores';

import { forwardedLiveHoldState } from '../../repositories/webMidi/forwardedLiveHoldState';

import { type LiveChannelForwardDependencies } from './forwardLiveChannelMessageToHostedSink';
import { midiMessageHandlerDependencies } from './midiMessageHandlerDependencies';
import { releaseStrandedForwardedHolds } from './releaseStrandedForwardedHolds';
import { resolveHostedLiveSink } from './resolveHostedLiveSink';
import { webMidiSubscriptionState } from './webMidiSubscriptionState';

/** Release the holds of every track whose hosted sink is no longer the device that holds them. */
function releaseMovedHostedSinkHolds(deps: LiveChannelForwardDependencies): void {
    const tracks = deps.getTrackStoreState()?.tracks ?? [];
    const heldTrackIds = new Set(Array.from(forwardedLiveHoldState.values(), ({ trackId }) => trackId));
    for (const trackId of heldTrackIds) {
        const track = tracks.find((candidate) => candidate.id === trackId);
        releaseStrandedForwardedHolds(deps.sendNativeLiveMidiChannel, {
            trackId,
            hostedSinkId: resolveHostedLiveSink(track, deps)?.id ?? null,
        });
    }
}

/**
 * Follow the tracks so a pedal or wheel the player holds on a hosted
 * instrument is released there as soon as the track's live input stops
 * reaching it (#7685): an instrument inserted ahead of it, the sink becoming a
 * built-in or MIDI transform device, or the device removed. The player's own
 * lift or recentre would go to the new sink, so the old one is sent it now,
 * without waiting for further input.
 */
export const subscribeToHostedSinkMoves = inject(midiMessageHandlerDependencies)(
    (deps) =>
        function subscribeToHostedSinkMoves(): void {
            if (webMidiSubscriptionState.disposeHostedSinkSubscription) {
                return;
            }
            webMidiSubscriptionState.disposeHostedSinkSubscription = trackStore.subscribe(() => {
                releaseMovedHostedSinkHolds(deps);
            });
        }
);
