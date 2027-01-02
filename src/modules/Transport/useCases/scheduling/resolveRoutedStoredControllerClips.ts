import { isMidiTransformDevice } from '#/modules/AudioEngine/useCases';
import { resolveMidiOutputDestinationTrack, shouldWithholdTrackMidi } from '#/utils/midiOutputRouting';

import { frozenBufferIdOf } from './frozenBufferIdOf';
import { resolveStoredControllerClips } from './resolveStoredControllerClips';

import type { trackStore } from '#/modules/Arrangement/stores';
import type { MidiStoreState } from '#/modules/MIDI/stores';

type SchedulerTrack = NonNullable<(typeof trackStore)['value']>['tracks'][number];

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
    const instrumentHasSidechainFeed = preFaderSidechainSourceIds?.has(instrumentTrack.id) ?? false;
    if (
        instrumentTrack.disabled ||
        (!instrumentHasSidechainFeed && shouldWithholdTrackMidi(instrumentTrack, busTrackIds)) ||
        frozenBufferIdOf(instrumentTrack)
    ) {
        return [];
    }
    const clips = [];
    for (const candidate of tracks) {
        let candidateWithheld = candidate.muted;
        if (candidate.id === instrumentTrack.id) {
            candidateWithheld = !instrumentHasSidechainFeed && shouldWithholdTrackMidi(candidate, busTrackIds);
        }
        if (
            candidate.kind !== 'midi' ||
            candidate.disabled ||
            candidateWithheld ||
            candidate.devices.some((device) => isMidiTransformDevice(device.type))
        ) {
            continue;
        }
        if (resolveMidiOutputDestinationTrack(tracks, candidate)?.id !== instrumentTrack.id) {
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
