import { type Track, type TrackAlternative } from './Track';

function alternativeUsesEntityId(alternative: Partial<TrackAlternative>, id: string): boolean {
    return alternative.id === id || (alternative.clips?.some((clip) => clip.id === id) ?? false);
}

export function trackUsesEntityId(track: Partial<Track>, id: string): boolean {
    return (
        track.id === id ||
        (track.midiFx?.some((fx) => fx.id === id) ?? false) ||
        (track.devices?.some((device) => device.id === id) ?? false) ||
        (track.clips?.some((clip) => clip.id === id) ?? false) ||
        (track.alternatives?.some((alternative) => alternativeUsesEntityId(alternative, id)) ?? false)
    );
}

/** Every entity id a track contributes, including each stored alternative snapshot's clips. */
export function trackEntityIds(track: Partial<Track>): string[] {
    const ids: string[] = [];
    if (track.id !== undefined) {
        ids.push(track.id);
    }
    for (const fx of track.midiFx ?? []) {
        ids.push(fx.id);
    }
    for (const device of track.devices ?? []) {
        ids.push(device.id);
    }
    for (const clip of track.clips ?? []) {
        ids.push(clip.id);
    }
    for (const alternative of track.alternatives ?? []) {
        ids.push(alternative.id);
        for (const clip of alternative.clips ?? []) {
            ids.push(clip.id);
        }
    }
    return ids;
}
