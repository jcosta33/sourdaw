import { type Track } from './Track';

/**
 * Every entity id a track holds for the project-wide namespace: its own id,
 * device and MIDI effect ids, held clip ids, every alternative id and each
 * inactive alternative's clip ids. The active alternative's stored `clips`
 * array is a stale snapshot (its live contents are `track.clips`), so its
 * stored clip ids are deliberately not counted.
 */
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
        if (alternative.id === track.activeAlternativeId) {
            continue;
        }
        for (const clip of alternative.clips) {
            ids.push(clip.id);
        }
    }
    return ids;
}

export function trackUsesEntityId(track: Partial<Track>, id: string): boolean {
    return trackEntityIds(track).includes(id);
}
