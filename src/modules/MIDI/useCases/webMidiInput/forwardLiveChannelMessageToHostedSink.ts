import { logger } from '#/infra/logger/appLogger';
import { type sendNativeLiveMidiChannel } from '#/modules/AudioEngine/useCases';

import { forwardedLiveHoldKey } from '../../repositories/webMidi/forwardedLiveHoldKey';
import { forwardedLiveHoldState, type ForwardedLiveHold } from '../../repositories/webMidi/forwardedLiveHoldState';
import { getTargetTrackId } from '../../repositories/webMidi/getTargetTrackId';

import { recordForwardedLiveMessage } from './recordForwardedLiveMessage';
import { releaseStrandedForwardedHolds } from './releaseStrandedForwardedHolds';
import { resolveHostedLiveSink } from './resolveHostedLiveSink';
import { resolveInstrumentTrack } from './resolveInstrumentTrack';
import { type NativeNoteSinkDependencies } from './resolveNativeNoteSink';

import type { TrackStoreState } from '#/modules/Arrangement/stores';

type LiveChannelMessage = Parameters<typeof sendNativeLiveMidiChannel>[0]['message'];

export type LiveChannelForwardDependencies = NativeNoteSinkDependencies &
    Readonly<{
        getTrackStoreState: () => TrackStoreState | null;
        sendNativeLiveMidiChannel: typeof sendNativeLiveMidiChannel;
    }>;

/**
 * Take back the hold a forward recorded when the engine did not accept it: the
 * instrument never received the press or the bend, so there is nothing to
 * release. A later message on the same pedal or wheel that has recorded its own
 * entry since is left alone; its own answer settles it.
 */
function withdrawUnacceptedHold(hold: ForwardedLiveHold | null): void {
    if (!hold) {
        return;
    }
    const key = forwardedLiveHoldKey(hold);
    if (forwardedLiveHoldState.get(key) === hold) {
        forwardedLiveHoldState.delete(key);
    }
}

/**
 * Pass a channel voice message the keyboard sent through to the hosted
 * instrument its live notes go to (#7685): MIDI thru, so a controller, a bend
 * or channel pressure played live reaches a CLAP or VST3 instrument as the raw
 * message, whatever the instrument does with it.
 *
 * The sink is resolved exactly as a live note-on resolves it, and only a hosted
 * one takes the message: a built-in body voices keys alone and has its own
 * routes for the pedals and controllers it reads. A track holding a MIDI
 * transform device sends its notes through that device and never to the sink,
 * so a message the notes do not accompany is not sent there either.
 *
 * A press or an off-centre bend is recorded as held when it is sent, in input
 * order, so a release that runs before the engine answers (a target switch, an
 * input reset) already sees it, and is withdrawn if the engine does not accept
 * it.
 */
export function forwardLiveChannelMessageToHostedSink(
    deps: LiveChannelForwardDependencies,
    input: Readonly<{ channel: number; message: LiveChannelMessage }>
): void {
    const targetTrackId = getTargetTrackId();
    if (!targetTrackId) {
        return;
    }
    const instrumentTrack = resolveInstrumentTrack(deps.getTrackStoreState(), targetTrackId)?.instrumentTrack;
    const hostedSink = resolveHostedLiveSink(instrumentTrack, deps);
    // A sink move releases on the track store's own change
    // (`subscribeToHostedSinkMoves`); this covers a message that arrives first.
    // The holds are kept under the instrument track, which for a pad child is
    // its parent rather than the target.
    releaseStrandedForwardedHolds(deps.sendNativeLiveMidiChannel, {
        trackId: instrumentTrack?.id ?? targetTrackId,
        hostedSinkId: hostedSink?.id ?? null,
    });
    if (!instrumentTrack || !hostedSink) {
        return;
    }
    const forwarded = {
        trackId: instrumentTrack.id,
        deviceId: hostedSink.id,
        channel: input.channel,
        message: input.message,
    };
    const held = recordForwardedLiveMessage(forwarded);
    void sendWithdrawingUnaccepted(deps.sendNativeLiveMidiChannel, forwarded, held);
}

async function sendWithdrawingUnaccepted(
    send: LiveChannelForwardDependencies['sendNativeLiveMidiChannel'],
    forwarded: Parameters<LiveChannelForwardDependencies['sendNativeLiveMidiChannel']>[0],
    held: ForwardedLiveHold | null
): Promise<void> {
    try {
        if (await send(forwarded)) {
            return;
        }
        withdrawUnacceptedHold(held);
    } catch (error) {
        withdrawUnacceptedHold(held);
        logger.warn('[MIDI] Forwarding a live channel message to a hosted instrument failed:', error);
    }
}
