import { hasExactAudioSourceFields } from '#/utils/hasExactAudioSourceFields';

import { type Clip } from '../../models/Track';
import { type TrackState } from '../../repositories/track/getTrackState';
import { consumedStretchFactor } from '../clipEditing/consumedStretchFactor';
import { cutEdgeFadeEntry } from '../clipEditing/cutEdgeFadeEntry';
import { selectedTimeRangeDeletionInput } from '../clipEditing/selectedTimeRangeDeletionInput';
import { stripCutEdgeMicroFades } from '../clipEditing/stripCutEdgeMicroFades';

import { rightSurvivorMatches } from './rightSurvivorMatches';

export type SatelliteOwnerTrackContext = {
    beforeIds: ReadonlySet<string>;
    afterIds: ReadonlySet<string>;
    afterIdCounts: ReadonlyMap<string, number>;
    range: { startBeat: number; endBeat: number };
};

function findSelectedRangeSpanningSurvivorId(input: {
    clip: Clip;
    nextTrack: TrackState['tracks'][number];
    beforeIds: ReadonlySet<string>;
    afterIdCounts: ReadonlyMap<string, number>;
    range: { startBeat: number; endBeat: number };
}): string | null {
    const { clip, nextTrack, beforeIds, afterIdCounts, range } = input;
    const hasLeftHalf = nextTrack.clips.some(
        (candidate) =>
            candidate.id === clip.id && candidate.startBeat === clip.startBeat && candidate.endBeat === range.startBeat
    );
    if (!hasLeftHalf) {
        return null;
    }
    const timelineDelta = range.endBeat - clip.startBeat;
    const contentDelta = timelineDelta * consumedStretchFactor(clip);
    const survivors = nextTrack.clips.filter(
        (candidate) =>
            !beforeIds.has(candidate.id) &&
            afterIdCounts.get(candidate.id) === 1 &&
            rightSurvivorMatches(
                candidate,
                clip,
                stripCutEdgeMicroFades(
                    {
                        ...clip,
                        id: candidate.id,
                        startBeat: range.endBeat,
                        endBeat: clip.endBeat,
                        name: `${clip.name} (R)`,
                        ...cutEdgeFadeEntry({ start: true, end: false }),
                        audioOffsetBeats: (clip.audioOffsetBeats ?? 0) + contentDelta,
                        ...selectedTimeRangeDeletionInput.selectedRangeRightContentEntry(clip, range.endBeat),
                    },
                    { start: true, end: false }
                )
            )
    );
    const survivor = survivors[0];
    return survivors.length === 1 && survivor ? survivor.id : null;
}

export function collectSelectedRangeTrackSatelliteOwners(input: {
    track: TrackState['tracks'][number];
    nextTrack: TrackState['tracks'][number];
    context: SatelliteOwnerTrackContext;
    owners: Set<string>;
}): void {
    const { track, nextTrack, context, owners } = input;
    const { beforeIds, afterIds, afterIdCounts, range } = context;
    for (const clip of track.clips) {
        if (!hasExactAudioSourceFields(clip)) {
            continue;
        }
        if (!afterIds.has(clip.id) && clip.startBeat >= range.startBeat && clip.endBeat <= range.endBeat) {
            owners.add(clip.id);
            continue;
        }
        if (clip.startBeat < range.startBeat && clip.endBeat > range.endBeat) {
            const survivorId = findSelectedRangeSpanningSurvivorId({
                clip,
                nextTrack,
                beforeIds,
                afterIdCounts,
                range,
            });
            if (survivorId !== null) {
                owners.add(survivorId);
            }
        }
    }
}
