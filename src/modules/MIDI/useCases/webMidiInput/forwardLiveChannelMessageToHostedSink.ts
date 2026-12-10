import { findMidiTransformDevice, type sendNativeLiveMidiChannel } from '#/modules/AudioEngine/useCases';

import { getTargetTrackId } from '../../repositories/webMidi/getTargetTrackId';
import { recordForwardedLiveMessage } from '../../repositories/webMidi/recordForwardedLiveMessage';

import { liftStrandedForwardedPedals } from './liftStrandedForwardedPedals';
import { resolveInstrumentTrack } from './resolveInstrumentTrack';
import { resolveNativeNoteSink, type NativeNoteSinkDependencies } from './resolveNativeNoteSink';

import type { TrackStoreState } from '#/modules/Arrangement/stores';

type LiveChannelMessage = Parameters<typeof sendNativeLiveMidiChannel>[0]['message'];

export type LiveChannelForwardDependencies = NativeNoteSinkDependencies &
    Readonly<{
        getTrackStoreState: () => TrackStoreState | null;
        sendNativeLiveMidiChannel: typeof sendNativeLiveMidiChannel;
    }>;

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
    const takesNotesThroughTransform = instrumentTrack && findMidiTransformDevice(instrumentTrack.devices);
    const sink = instrumentTrack && !takesNotesThroughTransform ? resolveNativeNoteSink(instrumentTrack, deps) : null;
    const hostedSink = sink?.externalInstanceId === undefined ? null : sink;
    // The track's hosted sink can move, or stop being one, while a pedal is down
    // (a device inserted ahead, a transform device, a built-in instrument): the
    // lift would not reach the old device, so free its pedals before anything else.
    liftStrandedForwardedPedals(deps.sendNativeLiveMidiChannel, {
        trackId: instrumentTrack?.id ?? targetTrackId,
        hostedSinkId: hostedSink?.id ?? null,
    });
    if (!instrumentTrack || !hostedSink) {
        return;
    }
    recordForwardedLiveMessage({
        trackId: instrumentTrack.id,
        deviceId: hostedSink.id,
        channel: input.channel,
        message: input.message,
    });
    void deps.sendNativeLiveMidiChannel({
        trackId: instrumentTrack.id,
        deviceId: hostedSink.id,
        channel: input.channel,
        message: input.message,
    });
}
