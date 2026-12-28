import { getTrackById } from '../../repositories/track/getTrackById';
import { updateTrack } from '../../repositories/track/updateTrack';

export function toggleChordTrackFollow(trackId: string): void {
    const track = getTrackById(trackId);
    if (track?.kind === 'vca') {
        return;
    }
    updateTrack(trackId, (candidate) => {
        if (candidate.kind === 'vca') {
            return candidate;
        }
        return {
            ...candidate,
            followChordTrack: !candidate.followChordTrack,
        };
    });
}
