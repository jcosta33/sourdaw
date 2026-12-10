import { inject } from '#/infra/di/inject';
import { trackStore } from '#/modules/Arrangement/stores';
import { nativeCarriedChainStore, nativeGraphAcceptanceStore } from '#/modules/AudioEngine/stores';

import { forwardedLiveHoldState } from '../../repositories/webMidi/forwardedLiveHoldState';

import { type LiveChannelForwardDependencies } from './forwardLiveChannelMessageToHostedSink';
import { midiMessageHandlerDependencies } from './midiMessageHandlerDependencies';
import { releaseStrandedForwardedHolds } from './releaseStrandedForwardedHolds';
import { resolveHostedLiveSink } from './resolveHostedLiveSink';
import { retryOwedForwardedLiveReleases } from './retryOwedForwardedLiveReleases';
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

function releaseMovedAndOwedHolds(deps: LiveChannelForwardDependencies): void {
    releaseMovedHostedSinkHolds(deps);
    retryOwedForwardedLiveReleases(deps.sendNativeLiveMidiChannel);
}

/**
 * Follow the tracks so a pedal or wheel the player holds on a hosted
 * instrument is released there as soon as the track's live input stops
 * reaching it (#7685): an instrument inserted ahead of it, the sink becoming a
 * built-in or MIDI transform device, or the device removed. The player's own
 * lift or recentre would go to the new sink, so the old one is sent it now,
 * without waiting for further input.
 *
 * The sink is resolved as a live note resolves it, over the devices the native
 * session carries, and that record changes after the track store does: a chain
 * edit is applied to the engine and recorded only once the engine has realized
 * it. So both are followed, and the old instrument is released when the change
 * that moves the notes away from it lands, never while they still go to it. A
 * native stop forgets that record, because the parked session takes no live
 * input, notes included, until the next Play: the instrument is released then.
 *
 * Each of those changes, and each graph batch the engine accepts from any
 * source (`nativeGraphAcceptanceStore`), also sends every owed release again:
 * an accepted batch means the cause of the refusal has cleared, so a pedal the
 * engine refused to lift does not wait for the player's next message.
 */
export const subscribeToHostedSinkMoves = inject(midiMessageHandlerDependencies)(
    (deps) =>
        function subscribeToHostedSinkMoves(): void {
            if (webMidiSubscriptionState.disposeHostedSinkSubscription) {
                return;
            }
            const disposeTrackSubscription = trackStore.subscribe(() => releaseMovedAndOwedHolds(deps));
            const disposeCarriedChainSubscription = nativeCarriedChainStore.subscribe(() =>
                releaseMovedAndOwedHolds(deps)
            );
            const disposeAcceptanceSubscription = nativeGraphAcceptanceStore.subscribe(() =>
                retryOwedForwardedLiveReleases(deps.sendNativeLiveMidiChannel)
            );
            webMidiSubscriptionState.disposeHostedSinkSubscription = () => {
                disposeTrackSubscription();
                disposeCarriedChainSubscription();
                disposeAcceptanceSubscription();
            };
        }
);
