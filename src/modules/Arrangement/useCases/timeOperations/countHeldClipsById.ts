import { getHeldClips } from '../../models/TrackAlternativeClips';
import { type TrackState } from '../../repositories/track/getTrackState';

export function countHeldClipsById(tracks: TrackState['tracks']): ReadonlyMap<string, number> {
    const counts = new Map<string, number>();
    for (const track of tracks) {
        for (const clip of getHeldClips(track)) {
            counts.set(clip.id, (counts.get(clip.id) ?? 0) + 1);
        }
    }
    return counts;
}
