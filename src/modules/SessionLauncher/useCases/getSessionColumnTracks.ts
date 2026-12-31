import { getLaunchableTracks } from './getLaunchableTracks';

type ColumnTrack = { readonly kind?: string; readonly clips: readonly unknown[] };

// VCA faders hold no clips. A bus can, but most are only for routing, so it takes a column once it holds one.
export function getSessionColumnTracks<TTrack extends ColumnTrack>(tracks: readonly TTrack[]): TTrack[] {
    return getLaunchableTracks(tracks).filter((track) => {
        if (track.kind === 'bus') {
            return track.clips.length > 0;
        }
        return track.kind !== 'vca';
    });
}
