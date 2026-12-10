import { logger } from '#/infra/logger/appLogger';
import { type sendNativeLiveMidiChannel } from '#/modules/AudioEngine/useCases';

import { type ForwardedLiveHold } from '../../repositories/webMidi/forwardedLiveHoldState';
import { getTargetTrackId } from '../../repositories/webMidi/getTargetTrackId';

import { recordForwardedLiveMessage, type ForwardedLiveRecord } from './recordForwardedLiveMessage';
import { releaseStrandedForwardedHolds } from './releaseStrandedForwardedHolds';
import { resolveHostedLiveSink } from './resolveHostedLiveSink';
import { resolveInstrumentTrack } from './resolveInstrumentTrack';
import { type NativeNoteSinkDependencies } from './resolveNativeNoteSink';
import { retryOwedForwardedLiveReleases } from './retryOwedForwardedLiveReleases';
import { undoUnacceptedForwardedRecord } from './undoUnacceptedForwardedRecord';

import type { TrackStoreState } from '#/modules/Arrangement/stores';

type LiveChannelSend = typeof sendNativeLiveMidiChannel;
type LiveChannelMessage = Parameters<LiveChannelSend>[0]['message'];

export type LiveChannelForwardDependencies = NativeNoteSinkDependencies &
    Readonly<{
        getTrackStoreState: () => TrackStoreState | null;
        sendNativeLiveMidiChannel: LiveChannelSend;
    }>;

/**
 * Whether the input still reaches the device `hold` sits on: by the stranded
 * sweep's own test, its track is the target's instrument track and the device
 * is that track's hosted sink.
 */
function isReachedByInput(deps: LiveChannelForwardDependencies, hold: ForwardedLiveHold): boolean {
    const targetTrackId = getTargetTrackId();
    if (!targetTrackId) {
        return false;
    }
    const instrumentTrack = resolveInstrumentTrack(deps.getTrackStoreState(), targetTrackId)?.instrumentTrack;
    return instrumentTrack?.id === hold.trackId && resolveHostedLiveSink(instrumentTrack, deps)?.id === hold.deviceId;
}

async function sendUndoingUnaccepted(
    deps: LiveChannelForwardDependencies,
    forwarded: Parameters<LiveChannelSend>[0],
    recorded: ForwardedLiveRecord
): Promise<void> {
    try {
        if (await deps.sendNativeLiveMidiChannel(forwarded)) {
            return;
        }
        undoUnacceptedForwardedRecord(recorded, (hold) => isReachedByInput(deps, hold));
        logger.warn('[MIDI] A hosted instrument was not sent a forwarded live channel message:', forwarded);
    } catch (error) {
        undoUnacceptedForwardedRecord(recorded, (hold) => isReachedByInput(deps, hold));
        logger.warn('[MIDI] Forwarding a live channel message to a hosted instrument failed:', forwarded, error);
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
 * What the message holds or lets go of is recorded when it is sent, in input
 * order, so a release that runs before the engine answers (a target switch, an
 * input reset) already sees it. The engine can refuse a message for a while (a
 * plugin detector busy, a lease or correlation refusal), so a forward it does
 * not accept is reported through the `[MIDI]` log and its record is put back:
 * a refused press holds nothing, and a refused lift, recentre or Reset All
 * Controllers leaves the pedal or wheel held for the next release to let go,
 * or, when input no longer reaches that device because a release already ran
 * meanwhile, owes its release. Every owed release is sent again first, ahead
 * of this message.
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
    retryOwedForwardedLiveReleases(deps.sendNativeLiveMidiChannel);
    if (!instrumentTrack || !hostedSink) {
        return;
    }
    const forwarded = {
        trackId: instrumentTrack.id,
        deviceId: hostedSink.id,
        channel: input.channel,
        message: input.message,
    };
    const recorded = recordForwardedLiveMessage(forwarded);
    void sendUndoingUnaccepted(deps, forwarded, recorded);
}
