import { getLaunchableTracks } from './getLaunchableTracks';

// The Session grid shows clips, and buses and VCA faders hold none.
export function getSessionColumnTracks<TTrack extends { readonly kind?: string }>(tracks: readonly TTrack[]): TTrack[] {
    return getLaunchableTracks(tracks).filter((track) => track.kind !== 'bus' && track.kind !== 'vca');
}
