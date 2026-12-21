import { isMidiTransformDevice } from '#/modules/AudioEngine/useCases';
import { resolveMidiOutputDestinationTrack } from '#/utils/midiOutputRouting';

import { prepareYeastTrackNotes, type PreparedYeastTrackNotes } from './prepareYeastTrackNotes';
import { resolveMidiWindowClips } from './resolveMidiWindowClips';

import type { Device, Track, trackStore } from '#/modules/Arrangement/stores';
import type { midiStore } from '#/modules/MIDI/stores';
import type { TransportState } from '../../models/TransportState';
import type { tempoMapStore } from '../../stores/tempoMapStore';
import type { SchedulerCancellation } from './schedulerCancellation';

function collectEnabledBusIds(tracks: readonly Track[]): ReadonlySet<string> {
    return new Set(tracks.filter((track) => track.kind === 'bus' && !track.disabled).map((track) => track.id));
}

function findTransformDevice(devices: readonly Device[]): Device | undefined {
    return devices.find((device) => isMidiTransformDevice(device.type));
}

function isTrackFrozen(track: Track): boolean {
    return track.freezeState.status === 'frozen' && Boolean(track.freezeState.frozenBufferId);
}

function hasAudiblePreFaderSend(track: Track, busIds: ReadonlySet<string>): boolean {
    return track.sends.some((send) => send.preFader && busIds.has(send.busId));
}

function isAudibleDirectTrack(track: Track, busIds: ReadonlySet<string>): boolean {
    if (track.disabled || isTrackFrozen(track)) {
        return false;
    }
    return !track.muted || hasAudiblePreFaderSend(track, busIds);
}

function resolveInitialYeastDevice(
    track: Track,
    tracks: readonly Track[],
    busIds: ReadonlySet<string>
): Device | undefined {
    if (track.kind !== 'midi' || track.disabled || isTrackFrozen(track)) {
        return undefined;
    }
    const ownYeast = findTransformDevice(track.devices);
    if (!track.midiOutputTrackId) {
        if (!isAudibleDirectTrack(track, busIds)) {
            return undefined;
        }
        return ownYeast;
    }
    if (track.muted) {
        return undefined;
    }
    const destination = resolveMidiOutputDestinationTrack(tracks, track);
    if (!destination || !isAudibleDirectTrack(destination, busIds)) {
        return undefined;
    }
    return ownYeast ?? findTransformDevice(destination.devices);
}

/** Prepare only the external MIDI work. No controller, note or source is emitted here. */
export async function prepareInitialMidiWindow(
    fromBeat: number,
    toBeat: number,
    transport: TransportState,
    cancellation: SchedulerCancellation,
    programme: {
        trackState: typeof trackStore.value;
        midiState: typeof midiStore.value;
        tempoState: typeof tempoMapStore.value;
        isCurrent: () => boolean;
    }
) {
    const { trackState, midiState, tempoState, isCurrent } = programme;
    const yeastByTrack = new Map<string, PreparedYeastTrackNotes>();
    const tracks = trackState?.tracks ?? [];
    const busIds = collectEnabledBusIds(tracks);
    if (midiState) {
        for (const track of tracks) {
            if (!isCurrent()) {
                return null;
            }
            const yeastDevice = resolveInitialYeastDevice(track, tracks, busIds);
            if (!yeastDevice) {
                continue;
            }
            const clips = resolveMidiWindowClips(track, fromBeat, toBeat);
            if (clips.length === 0) {
                continue;
            }
            const prepared = await prepareYeastTrackNotes(
                track,
                clips,
                midiState,
                fromBeat,
                toBeat,
                tempoState?.changes ?? [],
                transport,
                { ...cancellation, isCurrent },
                yeastDevice
            );
            if (!prepared || !isCurrent()) {
                return null;
            }
            yeastByTrack.set(track.id, prepared);
        }
    }
    return isCurrent() ? { fromBeat, toBeat, yeastByTrack, isCurrent } : null;
}

export type PreparedInitialMidiWindow = NonNullable<Awaited<ReturnType<typeof prepareInitialMidiWindow>>>;
