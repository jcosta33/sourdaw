import { findActiveVcaTrack, type Track } from '#/modules/Arrangement/stores';

export function isTrackMutedWithVca(track: Track, projectTracks: readonly Track[]): boolean {
    return track.muted || Boolean(findActiveVcaTrack(track.vcaGroupId, projectTracks)?.muted);
}
