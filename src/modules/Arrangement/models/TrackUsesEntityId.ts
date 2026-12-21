import { type Track, type TrackAlternative } from './Track';

function alternativeUsesEntityId(alt: Partial<TrackAlternative>, id: string): boolean {
    return Boolean(alt.id === id || alt.clips?.some((clip) => clip.id === id));
}

export function trackUsesEntityId(track: Partial<Track>, id: string): boolean {
    return Boolean(
        track.id === id ||
        track.midiFx?.some((fx) => fx.id === id) ||
        track.devices?.some((device) => device.id === id) ||
        track.clips?.some((clip) => clip.id === id) ||
        track.alternatives?.some((alt) => alternativeUsesEntityId(alt, id))
    );
}
