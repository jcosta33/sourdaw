import { type sendNativeLiveMidiChannel } from '#/modules/AudioEngine/useCases';

import { getTargetTrackId } from '../../repositories/webMidi/getTargetTrackId';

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
 * routes for the pedals and controllers it reads.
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
    const sink = instrumentTrack ? resolveNativeNoteSink(instrumentTrack, deps) : null;
    if (!instrumentTrack || !sink || sink.externalInstanceId === undefined) {
        return;
    }
    void deps.sendNativeLiveMidiChannel({
        trackId: instrumentTrack.id,
        deviceId: sink.id,
        channel: input.channel,
        message: input.message,
    });
}
