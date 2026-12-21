import { type Track } from './Track';
import { trackUsesEntityId } from './TrackUsesEntityId';

export type ProjectEntityIdState = {
    readonly tracks: readonly Partial<Track>[];
    readonly ghostClips?: readonly { readonly id: string }[] | undefined;
};

/**
 * Whether the project already gives `id` to a track, clip, device, MIDI effect,
 * alternative or ghost clip. An empty candidate id is never a free entity name.
 */
export function projectUsesEntityId(state: ProjectEntityIdState, id: string): boolean {
    if (id.length === 0) {
        return true;
    }
    return (
        state.tracks.some((track) => trackUsesEntityId(track, id)) ||
        (state.ghostClips?.some((clip) => clip.id === id) ?? false)
    );
}
