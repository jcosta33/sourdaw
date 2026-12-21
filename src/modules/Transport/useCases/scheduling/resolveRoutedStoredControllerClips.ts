import { isMidiTransformDevice } from '#/modules/AudioEngine/useCases';
import { resolveMidiOutputDestinationTrack } from '#/utils/midiOutputRouting';

import { frozenBufferIdOf } from './frozenBufferIdOf';
import { resolveStoredControllerClips } from './resolveStoredControllerClips';
import { shouldWithholdTrackMidi } from './shouldWithholdTrackMidi';

import type { trackStore } from '#/modules/Arrangement/stores';
import type { MidiStoreState } from '#/modules/MIDI/stores';

type SchedulerTrack = NonNullable<(typeof trackStore)['value']>['tracks'][number];

/**
 * What a relocation's restore sends for one routed destination device, from every active track routed to it:
 * a destination inside a clip and one across a gap run the same restore.
 */
export function resolveRoutedStoredControllerClips(input: {
    instrumentTrack: SchedulerTrack;
    tracks: readonly SchedulerTrack[];
    busTrackIds: ReadonlySet<string>;
    ccByClipId: MidiStoreState['ccByClipId'];
}) {
    const { instrumentTrack, tracks, busTrackIds, ccByClipId } = input;
    if (shouldWithholdTrackMidi(instrumentTrack, busTrackIds)) {
        return [];
    }
    const clips = [];
    for (const candidate of tracks) {
        let candidateWithheld = candidate.muted;
        if (candidate.id === instrumentTrack.id) {
            candidateWithheld = shouldWithholdTrackMidi(candidate, busTrackIds);
        }
        if (
            candidate.kind !== 'midi' ||
            candidate.disabled ||
            candidateWithheld ||
            frozenBufferIdOf(candidate) ||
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
