import { logger } from '#/infra/logger/appLogger';
import { type sendNativeLiveMidiChannel } from '#/modules/AudioEngine/useCases';

import { getTargetTrackId } from '../../repositories/webMidi/getTargetTrackId';

import { isRoutedLiveInputWithheld } from './isRoutedLiveInputWithheld';
import { readHoldsLetGoByMessage } from './readHoldsLetGoByMessage';
import { releaseLiveHoldsReportingFailure, type LiveHoldReleaseDependencies } from './releaseLiveHoldsReportingFailure';
import { resolveHostedLiveSink } from './resolveHostedLiveSink';
import { resolveInstrumentTrack } from './resolveInstrumentTrack';
import { type NativeNoteSinkDependencies } from './resolveNativeNoteSink';
import { resolveStructuralHostedSink } from './resolveStructuralHostedSink';

import type { Track, TrackStoreState } from '#/modules/Arrangement/stores';

type LiveChannelSend = typeof sendNativeLiveMidiChannel;
type LiveChannelMessage = Parameters<LiveChannelSend>[0]['message'];

export type LiveChannelForwardDependencies = NativeNoteSinkDependencies &
    LiveHoldReleaseDependencies &
    Readonly<{
        getTrackStoreState: () => TrackStoreState | null;
        sendNativeLiveMidiChannel: LiveChannelSend;
    }>;

/**
 * A forward the engine did not take never delivered its lift, and the engine
 * keeps the player's claim until a lift reaches it. The send itself owes that
 * release inside its own turn on the session chain (`letsGo`), so a press
 * forwarded while the lift was in flight can never land ahead of it; this only
 * reports the refusal.
 */
async function sendReportingRefusal(
    deps: LiveChannelForwardDependencies,
    forwarded: Parameters<LiveChannelSend>[0]
): Promise<void> {
    try {
        if (!(await deps.sendNativeLiveMidiChannel(forwarded))) {
            logger.warn('[MIDI] A hosted instrument was not sent a forwarded live channel message:', forwarded);
        }
    } catch (error) {
        logger.warn('[MIDI] Forwarding a live channel message to a hosted instrument failed:', forwarded, error);
    }
}

/**
 * A parked session carries no hosted device, so a lift the instrument would
 * take is dropped: ask the engine to let go what it holds on that channel
 * instead, because the engine keeps the player's claim until a lift reaches it.
 */
function releaseWhatAParkedLiftLetsGo(
    deps: LiveChannelForwardDependencies,
    instrumentTrack: Track,
    input: Readonly<{ channel: number; message: LiveChannelMessage }>,
    targetTrack?: Track
): void {
    if (!resolveStructuralHostedSink(instrumentTrack, deps, targetTrack)) {
        return;
    }
    const letGo = readHoldsLetGoByMessage(input.message);
    if (letGo) {
        void releaseLiveHoldsReportingFailure(deps, { channel: input.channel, ...letGo });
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
 * so a message the notes do not accompany is not sent there either. A forward
 * the engine refuses or fails to take is reported through the `[MIDI]` log; when
 * the message lets something go (a pedal lift, Reset All Controllers, a centred
 * bend) the forward names what it lets go (`letsGo`), and the send owes the
 * release of it on its channel inside its own turn on the session chain, since
 * its lift never arrived: a press forwarded behind it then carries that release
 * ahead of itself. A press or any other message is only logged.
 *
 * Nothing is remembered of what the message holds: the engine owns what the
 * player holds on the instrument and releases it from its own record. Input
 * that stops reaching the instrument asks for that release elsewhere (a target
 * or sink move, an input reset, a teardown, a controller withheld from the
 * instrument). Here, while the session is parked (a Stop forgot its carried
 * devices), a message that lets something go (a pedal lift, Reset All
 * Controllers, a centred bend) asks for the release of what it names on its
 * channel, because it would be dropped; a press or any other message while
 * parked stays dropped, and a parked session plays no hosted instrument.
 */
export function forwardLiveChannelMessageToHostedSink(
    deps: LiveChannelForwardDependencies,
    input: Readonly<{ channel: number; message: LiveChannelMessage }>
): void {
    const targetTrackId = getTargetTrackId();
    if (!targetTrackId) {
        return;
    }
    const trackState = deps.getTrackStoreState();
    const targetTrack = trackState?.tracks.find((track) => track.id === targetTrackId);
    // A pad child's notes sound on its parent, so the sink is the instrument track's.
    const instrumentTrack = resolveInstrumentTrack(trackState, targetTrackId)?.instrumentTrack;
    if (!instrumentTrack) {
        return;
    }
    if (isRoutedLiveInputWithheld(trackState, targetTrackId)) {
        releaseWhatAParkedLiftLetsGo(deps, instrumentTrack, input, targetTrack);
        return;
    }
    const hostedSink = resolveHostedLiveSink(instrumentTrack, deps, targetTrack);
    if (!hostedSink) {
        releaseWhatAParkedLiftLetsGo(deps, instrumentTrack, input, targetTrack);
        return;
    }
    const forwarded: Parameters<LiveChannelSend>[0] = {
        trackId: instrumentTrack.id,
        deviceId: hostedSink.id,
        channel: input.channel,
        message: input.message,
    };
    const letGo = readHoldsLetGoByMessage(input.message);
    void sendReportingRefusal(deps, letGo ? { ...forwarded, letsGo: letGo } : forwarded);
}
