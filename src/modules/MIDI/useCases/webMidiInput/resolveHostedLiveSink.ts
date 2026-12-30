import { findMidiTransformDevice } from '#/modules/AudioEngine/useCases';

import { resolveNativeNoteSink, type NativeNoteSinkDependencies } from './resolveNativeNoteSink';

import type { Device, Track } from '#/modules/Arrangement/stores';

/**
 * The hosted device the track's live notes go to, or `null` where they reach
 * none: no track, a MIDI transform device taking the notes instead, or a sink
 * that is not hosted.
 */
export function resolveHostedLiveSink(
    instrumentTrack: Track | undefined,
    deps: NativeNoteSinkDependencies,
    targetTrack?: Track
): Device | null {
    if (!instrumentTrack) {
        return null;
    }
    if (
        findMidiTransformDevice(instrumentTrack.devices) ||
        (targetTrack && findMidiTransformDevice(targetTrack.devices))
    ) {
        return null;
    }
    const sink = resolveNativeNoteSink(instrumentTrack, deps);
    return sink?.externalInstanceId === undefined ? null : sink;
}
