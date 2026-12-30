import { resolveMidiOutputDestinationTrack } from '#/utils/midiOutputRouting';

import { isMidiTransformDevice } from '../deviceCapabilities/isMidiTransformDevice';

import { frozenBake } from './frozenBake';
import { hasReplacedLocalInstrument } from './hasReplacedLocalInstrument';
import { nativeMidiNoteSink } from './nativeMidiNoteSink';

import type { Track } from '#/modules/Arrangement/stores';

type FrozenBake = ReturnType<typeof frozenBake>;

export type LiveTrackCarrierRouting = {
    readonly bakesByTrackId: ReadonlyMap<string, FrozenBake>;
    readonly bakedStripIds: ReadonlySet<string>;
    /** The destination to mark Web Audio for a non-audio clip, absent when it stays native. */
    readonly webVoicedDestinationIdByTrackId: ReadonlyMap<string, string>;
    readonly webVoicedStripIds: ReadonlySet<string>;
};

type TrackCarrierPlan = {
    readonly destinationId: string;
    readonly markYeastDestinationWebVoiced: boolean;
    readonly destinationNativeVoiced: boolean;
};

function resolveCarrierDestination(track: Track, stripTracks: readonly Track[]): Track | null {
    if (track.kind !== 'midi') {
        return track;
    }
    return resolveMidiOutputDestinationTrack(stripTracks, track);
}

function isDestinationBlockedForSource(input: {
    track: Track;
    destination: Track;
    bakedStripIds: ReadonlySet<string>;
    midiYeastSource: boolean;
}): boolean {
    const { track, destination, bakedStripIds, midiYeastSource } = input;
    if (destination.id === track.id) {
        return false;
    }
    if (bakedStripIds.has(destination.id)) {
        return true;
    }
    return track.muted && !midiYeastSource;
}

function resolveDestinationNativeVoiced(input: {
    destination: Track;
    hasYeast: boolean;
    attachedInstanceIds: ReadonlySet<string>;
    bakedStripIds: ReadonlySet<string>;
}): boolean {
    const { destination, hasYeast, attachedInstanceIds, bakedStripIds } = input;
    if (hasYeast) {
        return false;
    }
    return nativeMidiNoteSink({ track: destination, attachedInstanceIds, bakedStripIds }).outcome === 'voiced';
}

function indexFrozenBakes(
    clipTracks: readonly Track[],
    stripTracks: readonly Track[],
    readBuffer: (bufferId: string) => AudioBuffer | undefined
): { bakesByTrackId: Map<string, FrozenBake>; bakedStripIds: Set<string> } {
    const bakesByTrackId = new Map<string, FrozenBake>();
    const bakedStripIds = new Set<string>();
    for (const track of clipTracks) {
        if (hasReplacedLocalInstrument(track, stripTracks)) {
            continue;
        }
        const bake = frozenBake({ track, readBuffer });
        bakesByTrackId.set(track.id, bake);
        if (bake) {
            bakedStripIds.add(track.id);
        }
    }
    return { bakesByTrackId, bakedStripIds };
}

function resolveTrackCarrierPlan(input: {
    track: Track;
    stripTracks: readonly Track[];
    attachedInstanceIds: ReadonlySet<string>;
    bakedStripIds: ReadonlySet<string>;
}): TrackCarrierPlan | null {
    const { track, stripTracks, attachedInstanceIds, bakedStripIds } = input;
    if (bakedStripIds.has(track.id)) {
        return null;
    }
    const routedAway = hasReplacedLocalInstrument(track, stripTracks);
    if (!routedAway && track.freezeState.status === 'frozen' && track.freezeState.frozenBufferId) {
        return null;
    }
    const destination = resolveCarrierDestination(track, stripTracks);
    if (destination === null || destination.disabled) {
        return null;
    }
    const hasYeast = track.devices.some((device) => isMidiTransformDevice(device.type));
    const midiYeastSource = track.kind === 'midi' && hasYeast;
    // A routed Yeast source may be unmuted mid-play. Its destination has to stay
    // Web Audio-carried from the start so that unmute can sound through it.
    if (isDestinationBlockedForSource({ track, destination, bakedStripIds, midiYeastSource })) {
        return null;
    }
    return {
        destinationId: destination.id,
        markYeastDestinationWebVoiced: midiYeastSource,
        destinationNativeVoiced: resolveDestinationNativeVoiced({
            destination,
            hasYeast,
            attachedInstanceIds,
            bakedStripIds,
        }),
    };
}

export function projectLiveTrackCarrierRouting(input: {
    clipTracks: readonly Track[];
    stripTracks: readonly Track[];
    attachedInstanceIds: ReadonlySet<string>;
    readBuffer: (bufferId: string) => AudioBuffer | undefined;
}): LiveTrackCarrierRouting {
    const { clipTracks, stripTracks, attachedInstanceIds, readBuffer } = input;
    const { bakesByTrackId, bakedStripIds } = indexFrozenBakes(clipTracks, stripTracks, readBuffer);
    const webVoicedStripIds = new Set<string>();
    const webVoicedDestinationIdByTrackId = new Map<string, string>();
    for (const track of clipTracks) {
        const plan = resolveTrackCarrierPlan({ track, stripTracks, attachedInstanceIds, bakedStripIds });
        if (plan === null) {
            continue;
        }
        if (plan.markYeastDestinationWebVoiced) {
            webVoicedStripIds.add(plan.destinationId);
        }
        if (!plan.destinationNativeVoiced) {
            webVoicedDestinationIdByTrackId.set(track.id, plan.destinationId);
        }
    }
    return { bakesByTrackId, bakedStripIds, webVoicedDestinationIdByTrackId, webVoicedStripIds };
}
