import { type CommittedLoopStation } from '#/utils/loopStationProjectData';
import { isRecord } from '#/utils/structuralEquality';

function addTrackIds(rows: unknown, presentIds: Set<string>, audioIds: Set<string>): void {
    if (!Array.isArray(rows)) {
        return;
    }
    for (const track of rows) {
        if (isRecord(track) && typeof track.id === 'string') {
            presentIds.add(track.id);
            if (track.kind === 'audio') {
                audioIds.add(track.id);
            }
        }
    }
}

/**
 * Return true only when a committed loop names a present non-audio track.
 * A missing owner is allowed: a concurrent remote track deletion can orphan
 * the loop while its committed PCM is still preserved.
 */
export function hasCommittedLoopOnNonAudioTrack(
    loopStation: CommittedLoopStation | undefined,
    tracks: unknown,
    arrangements: unknown
): boolean {
    if (!loopStation?.slots.length) {
        return false;
    }
    const presentIds = new Set<string>();
    const audioIds = new Set<string>();
    addTrackIds(tracks, presentIds, audioIds);
    if (Array.isArray(arrangements)) {
        for (const arrangement of arrangements) {
            if (isRecord(arrangement) && isRecord(arrangement.tracks)) {
                addTrackIds(arrangement.tracks.tracks, presentIds, audioIds);
            }
        }
    }
    return loopStation.slots.some((slot) => presentIds.has(slot.trackId) && !audioIds.has(slot.trackId));
}
