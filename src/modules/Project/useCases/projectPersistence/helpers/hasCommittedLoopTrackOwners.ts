import { type CommittedLoopStation } from '#/utils/loopStationProjectData';
import { isRecord } from '#/utils/structuralEquality';

export function hasCommittedLoopTrackOwners(
    loopStation: CommittedLoopStation | undefined,
    tracks: unknown,
    arrangements: unknown
): boolean {
    if (!loopStation?.slots.length) {
        return true;
    }
    const audioTrackIds = new Set<string>();
    function addTracks(rows: unknown): void {
        if (!Array.isArray(rows)) {
            return;
        }
        for (const track of rows) {
            if (isRecord(track) && track.kind === 'audio' && typeof track.id === 'string') {
                audioTrackIds.add(track.id);
            }
        }
    }
    addTracks(tracks);
    if (Array.isArray(arrangements)) {
        for (const arrangement of arrangements) {
            if (isRecord(arrangement) && isRecord(arrangement.tracks)) {
                addTracks(arrangement.tracks.tracks);
            }
        }
    }
    return loopStation.slots.every((slot) => audioTrackIds.has(slot.trackId));
}
