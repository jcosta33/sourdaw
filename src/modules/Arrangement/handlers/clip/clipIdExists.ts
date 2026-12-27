import { getTrackStoreState } from '../../useCases/getTrackStoreState';

export function clipIdExists(clipId: string): boolean {
    const state = getTrackStoreState();
    if (!state) {
        return false;
    }
    if (Array.isArray(state.ghostClips) && state.ghostClips.some((clip) => clip.id === clipId)) {
        return true;
    }
    return state.tracks.some(
        (track) =>
            track.clips.some((clip) => clip.id === clipId) ||
            (Array.isArray(track.alternatives) &&
                track.alternatives.some((alternative) => alternative.clips.some((clip) => clip.id === clipId)))
    );
}
