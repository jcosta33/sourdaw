import { isMidiTransformDevice } from '#/modules/AudioEngine/useCases';
import { resolveMidiOutputDestinationTrack } from '#/utils/midiOutputRouting';

import { collectPreFaderSidechainSourceIds } from './hasActivePreFaderSidechainFeed';
import { prepareYeastTrackNotes, type PreparedYeastTrackNotes } from './prepareYeastTrackNotes';
import { resolveMidiWindowClips } from './resolveMidiWindowClips';

import type { Device, Track, trackStore } from '#/modules/Arrangement/stores';
import type { midiStore } from '#/modules/MIDI/stores';
import type { TransportState } from '../../models/TransportState';
import type { tempoMapStore } from '../../stores/tempoMapStore';
import type { BrowserPlayStartup } from './liveMidiProcessor';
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

function hasAudiblePreFaderFeed(
    track: Track,
    busIds: ReadonlySet<string>,
    preFaderSidechainSourceIds: ReadonlySet<string>
): boolean {
    return (
        track.sends.some((send) => send.preFader && busIds.has(send.busId)) ||
        preFaderSidechainSourceIds.has(track.id)
    );
}

function resolveRoutedInitialYeastDevice(
    track: Track,
    destination: Track,
    busIds: ReadonlySet<string>,
    preFaderSidechainSourceIds: ReadonlySet<string>
): Device | undefined {
    if (track.muted || isTrackFrozen(destination)) {
        return undefined;
    }
    if (destination.muted && !hasAudiblePreFaderFeed(destination, busIds, preFaderSidechainSourceIds)) {
        return undefined;
    }
    return findTransformDevice(track.devices) ?? findTransformDevice(destination.devices);
}

function resolveLocalInitialYeastDevice(
    track: Track,
    busIds: ReadonlySet<string>,
    preFaderSidechainSourceIds: ReadonlySet<string>
): Device | undefined {
    if (isTrackFrozen(track) || (track.muted && !hasAudiblePreFaderFeed(track, busIds, preFaderSidechainSourceIds))) {
        return undefined;
    }
    return findTransformDevice(track.devices);
}

/** The MIDI FX that will transform this track's window, or none when the window stays silent. */
function resolveInitialYeastDevice(
    track: Track,
    tracks: readonly Track[],
    busIds: ReadonlySet<string>,
    preFaderSidechainSourceIds: ReadonlySet<string>
): Device | undefined {
    if (track.kind !== 'midi' || track.disabled) {
        return undefined;
    }
    const destination = resolveMidiOutputDestinationTrack(tracks, track);
    if (!destination) {
        return undefined;
    }
    if (destination.id !== track.id) {
        return resolveRoutedInitialYeastDevice(track, destination, busIds, preFaderSidechainSourceIds);
    }
    return resolveLocalInitialYeastDevice(track, busIds, preFaderSidechainSourceIds);
}

type InitialTrackYeastPreparation = {
    track: Track;
    tracks: readonly Track[];
    busIds: ReadonlySet<string>;
    preFaderSidechainSourceIds: ReadonlySet<string>;
    midiState: NonNullable<typeof midiStore.value>;
    fromBeat: number;
    toBeat: number;
    tempoState: typeof tempoMapStore.value;
    transport: TransportState;
    cancellation: SchedulerCancellation;
    isCurrent: () => boolean;
    browserPlayStartup: BrowserPlayStartup | undefined;
};

async function prepareInitialTrackYeast({
    track,
    tracks,
    busIds,
    preFaderSidechainSourceIds,
    midiState,
    fromBeat,
    toBeat,
    tempoState,
    transport,
    cancellation,
    isCurrent,
    browserPlayStartup,
}: InitialTrackYeastPreparation): Promise<PreparedYeastTrackNotes | null | undefined> {
    const yeastDevice = resolveInitialYeastDevice(track, tracks, busIds, preFaderSidechainSourceIds);
    if (!yeastDevice) {
        return undefined;
    }
    const clips = resolveMidiWindowClips(track, fromBeat, toBeat);
    if (clips.length === 0) {
        return undefined;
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
        browserPlayStartup,
        yeastDevice
    );
    if (!prepared || !isCurrent()) {
        return null;
    }
    return prepared;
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
    const preFaderSidechainSourceIds = collectPreFaderSidechainSourceIds(tracks);
    if (midiState) {
        for (const track of tracks) {
            if (!isCurrent()) {
                return null;
            }
            const prepared = await prepareInitialTrackYeast({
                track,
                tracks,
                busIds,
                preFaderSidechainSourceIds,
                midiState,
                fromBeat,
                toBeat,
                tempoState,
                transport,
                cancellation,
                isCurrent,
                browserPlayStartup: programme.browserPlayStartup,
            });
            if (prepared === null) {
                return null;
            }
            if (prepared) {
                yeastByTrack.set(track.id, prepared);
            }
        }
    }
    return isCurrent() ? { fromBeat, toBeat, yeastByTrack, isCurrent } : null;
}

export type PreparedInitialMidiWindow = NonNullable<Awaited<ReturnType<typeof prepareInitialMidiWindow>>>;
