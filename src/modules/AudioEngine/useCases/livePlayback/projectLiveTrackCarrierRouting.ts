import { resolveMidiOutputDestinationTrack } from '#/utils/midiOutputRouting';

import { isMidiTransformDevice } from '../deviceCapabilities/isMidiTransformDevice';

import { frozenBake } from './frozenBake';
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

function indexFrozenBakes(
    clipTracks: readonly Track[],
    readBuffer: (bufferId: string) => AudioBuffer | undefined
): { bakesByTrackId: Map<string, FrozenBake>; bakedStripIds: Set<string> } {
    const bakesByTrackId = new Map<string, FrozenBake>();
    const bakedStripIds = new Set<string>();
    for (const track of clipTracks) {
        const bake = frozenBake({ track, readBuffer });
        bakesByTrackId.set(track.id, bake);
        if (bake) {
            bakedStripIds.add(track.id);
        }
    }
    return { bakesByTrackId, bakedStripIds };
}

function isMidiYeastSource(track: Track, hasYeast: boolean): boolean {
    return track.kind === 'midi' && hasYeast;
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
    if (track.freezeState.status === 'frozen' && track.freezeState.frozenBufferId) {
        return null;
    }
    const destination = track.kind === 'midi' ? resolveMidiOutputDestinationTrack(stripTracks, track) : track;
    if (destination === null || destination.disabled) {
        return null;
    }
    const hasYeast = track.devices.some((device) => isMidiTransformDevice(device.type));
    const midiYeastSource = isMidiYeastSource(track, hasYeast);
    // A routed Yeast source may be unmuted mid-play. Its destination has to stay
    // Web Audio-carried from the start so that unmute can sound through it.
    if (destination.id !== track.id && (bakedStripIds.has(destination.id) || (track.muted && !midiYeastSource))) {
        return null;
    }
    return {
        destinationId: destination.id,
        markYeastDestinationWebVoiced: midiYeastSource,
        destinationNativeVoiced:
            !hasYeast &&
            nativeMidiNoteSink({ track: destination, attachedInstanceIds, bakedStripIds }).outcome === 'voiced',
    };
}

export function projectLiveTrackCarrierRouting(input: {
    clipTracks: readonly Track[];
    stripTracks: readonly Track[];
    attachedInstanceIds: ReadonlySet<string>;
    readBuffer: (bufferId: string) => AudioBuffer | undefined;
}): LiveTrackCarrierRouting {
    const { clipTracks, stripTracks, attachedInstanceIds, readBuffer } = input;
    const { bakesByTrackId, bakedStripIds } = indexFrozenBakes(clipTracks, readBuffer);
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
