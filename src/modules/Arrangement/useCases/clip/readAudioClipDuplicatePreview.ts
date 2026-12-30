import { getHeldClips } from '../../models/TrackAlternativeClips';
import { resolveEligibleClipWriteTarget } from '../../stores/resolveEligibleClipWriteTarget';
import { trackStore } from '../../stores/trackStore';

import { buildDuplicateClipInput } from './buildDuplicateClipInput';
import { isClipDropCompatible } from './isClipDropCompatible';

export function readAudioClipDuplicatePreview(input: {
    clipId: string;
    destinationTrackId: string;
    startBeat: number;
    targetClipId: string;
}) {
    const state = trackStore.value;
    const sourceTarget = resolveEligibleClipWriteTarget({ clipId: input.clipId });
    const destinationTarget = resolveEligibleClipWriteTarget({ trackId: input.destinationTrackId });
    if (state === null || sourceTarget.status !== 'eligible' || destinationTarget.status !== 'eligible') {
        return null;
    }

    const source = state.tracks
        .find((track) => track.id === sourceTarget.trackId)
        ?.clips.find((clip) => clip.id === input.clipId);
    const destination = state.tracks.find((track) => track.id === destinationTarget.trackId);
    if (
        source?.type !== 'audio' ||
        destination === undefined ||
        destination.frozen ||
        !isClipDropCompatible(source.type, destination.kind)
    ) {
        return null;
    }

    const clips = state.tracks.flatMap(getHeldClips);
    if (
        clips.some((clip) => clip.id === input.targetClipId) ||
        state.ghostClips?.some((clip) => clip.id === input.targetClipId)
    ) {
        return null;
    }

    return {
        sourceClipId: source.id,
        clip: buildDuplicateClipInput(source, {
            targetClipId: input.targetClipId,
            destinationTrackId: input.destinationTrackId,
            startBeat: input.startBeat,
            existingClipNames: clips.map((clip) => clip.name),
        }),
    };
}
