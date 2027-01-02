import { isMidiTransformDevice } from '#/modules/AudioEngine/useCases';
import { resolveMidiOutputDestinationTrack, shouldWithholdTrackMidi } from '#/utils/midiOutputRouting';

import { frozenBufferIdOf } from './frozenBufferIdOf';
import { resolveStoredControllerClips } from './resolveStoredControllerClips';

import type { trackStore } from '#/modules/Arrangement/stores';
import type { MidiStoreState } from '#/modules/MIDI/stores';

type SchedulerTrack = NonNullable<(typeof trackStore)['value']>['tracks'][number];

function isTrackWithheld(
    track: SchedulerTrack,
    busTrackIds: ReadonlySet<string>,
    preFaderSidechainSourceIds?: ReadonlySet<string>
): boolean {
    if (track.disabled) {
        return true;
    }
    if (preFaderSidechainSourceIds?.has(track.id)) {
        return false;
    }
    return shouldWithholdTrackMidi(track, busTrackIds);
}

function isRoutableSourceCandidate({
    candidate,
    instrumentTrackId,
    tracks,
    busTrackIds,
    preFaderSidechainSourceIds,
}: {
    candidate: SchedulerTrack;
    instrumentTrackId: string;
    tracks: readonly SchedulerTrack[];
    busTrackIds: ReadonlySet<string>;
    preFaderSidechainSourceIds?: ReadonlySet<string>;
}): boolean {
    if (candidate.kind !== 'midi' || candidate.disabled) {
        return false;
    }
    let candidateWithheld = candidate.muted;
    if (candidate.id === instrumentTrackId) {
        candidateWithheld = isTrackWithheld(candidate, busTrackIds, preFaderSidechainSourceIds);
    }
    if (candidateWithheld || candidate.devices.some((device) => isMidiTransformDevice(device.type))) {
        return false;
    }
    return resolveMidiOutputDestinationTrack(tracks, candidate)?.id === instrumentTrackId;
}

/**
 * What a relocation's restore sends for one destination device, from every active
 * source routed to it: a destination inside a clip and one across a gap run the
 * same restore.
 */
export function resolveRoutedStoredControllerClips(input: {
    instrumentTrack: SchedulerTrack;
    tracks: readonly SchedulerTrack[];
    busTrackIds: ReadonlySet<string>;
    preFaderSidechainSourceIds?: ReadonlySet<string>;
    ccByClipId: MidiStoreState['ccByClipId'];
}) {
    const { instrumentTrack, tracks, busTrackIds, preFaderSidechainSourceIds, ccByClipId } = input;
    if (isTrackWithheld(instrumentTrack, busTrackIds, preFaderSidechainSourceIds)) {
        return [];
    }
    if (frozenBufferIdOf(instrumentTrack)) {
        return [];
    }
    const clips = [];
    for (const candidate of tracks) {
        if (
            !isRoutableSourceCandidate({
                candidate,
                instrumentTrackId: instrumentTrack.id,
                tracks,
                busTrackIds,
                preFaderSidechainSourceIds,
            })
        ) {
            continue;
        }
        clips.push(
            ...resolveStoredControllerClips({
                trackId: candidate.id,
                clips: candidate.clips,
                ccByClipId,
            })
        );
    }
    return clips;
}
