import { logger } from '#/infra/logger/appLogger';
import { type sendNativeLiveMidiChannel } from '#/modules/AudioEngine/useCases';

import { getTargetTrackId } from '../../repositories/webMidi/getTargetTrackId';

import { resolveHostedLiveSink } from './resolveHostedLiveSink';
import { resolveInstrumentTrack } from './resolveInstrumentTrack';
import { type NativeNoteSinkDependencies } from './resolveNativeNoteSink';

import type { TrackStoreState } from '#/modules/Arrangement/stores';

type LiveChannelSend = typeof sendNativeLiveMidiChannel;
type LiveChannelMessage = Parameters<LiveChannelSend>[0]['message'];

export type LiveChannelForwardDependencies = NativeNoteSinkDependencies &
    Readonly<{
        getTrackStoreState: () => TrackStoreState | null;
        sendNativeLiveMidiChannel: LiveChannelSend;
    }>;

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
 * the engine refuses or fails to take is reported through the `[MIDI]` log.
 *
 * Nothing is remembered of what the message holds: a pedal pressed or a wheel
 * bent here is not released when input stops reaching the instrument, which
 * the engine-owned release slice of #7685 closes.
 */
export function forwardLiveChannelMessageToHostedSink(
    deps: LiveChannelForwardDependencies,
    input: Readonly<{ channel: number; message: LiveChannelMessage }>
): void {
    const targetTrackId = getTargetTrackId();
    if (!targetTrackId) {
        return;
    }
    // A pad child's notes sound on its parent, so the sink is the instrument track's.
    const instrumentTrack = resolveInstrumentTrack(deps.getTrackStoreState(), targetTrackId)?.instrumentTrack;
    const hostedSink = resolveHostedLiveSink(instrumentTrack, deps);
    if (!instrumentTrack || !hostedSink) {
        return;
    }
    void sendReportingRefusal(deps, {
        trackId: instrumentTrack.id,
        deviceId: hostedSink.id,
        channel: input.channel,
        message: input.message,
    });
}
