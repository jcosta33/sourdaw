import { isMidiTransformDevice } from '#/modules/AudioEngine/useCases';

import { prepareYeastTrackNotes, type PreparedYeastTrackNotes } from './prepareYeastTrackNotes';
import { resolveMidiWindowClips } from './resolveMidiWindowClips';

import type { Track, trackStore } from '#/modules/Arrangement/stores';
import type { midiStore } from '#/modules/MIDI/stores';
import type { TransportState } from '../../models/TransportState';
import type { tempoMapStore } from '../../stores/tempoMapStore';
import type { BrowserPlayStartup } from './liveMidiProcessor';
import type { SchedulerCancellation } from './schedulerCancellation';

function collectEnabledBusIds(tracks: readonly Track[]): ReadonlySet<string> {
    return new Set(tracks.filter((track) => track.kind === 'bus' && !track.disabled).map((track) => track.id));
}

function shouldPrepareYeastTrack(track: Track, busIds: ReadonlySet<string>): boolean {
    if (track.kind !== 'midi' || track.disabled) {
        return false;
    }
    if (track.muted && !track.sends.some((send) => send.preFader && busIds.has(send.busId))) {
        return false;
    }
    if (track.freezeState.status === 'frozen' && track.freezeState.frozenBufferId) {
        return false;
    }
    return track.devices.some((device) => isMidiTransformDevice(device.type));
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
        browserPlayStartup?: BrowserPlayStartup;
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
            if (!shouldPrepareYeastTrack(track, busIds)) {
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
                programme.browserPlayStartup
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
