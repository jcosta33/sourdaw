import { type Track } from './Track';
import { getHeldClips } from './TrackAlternativeClips';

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
    const heldClips = getHeldClips({
        activeAlternativeId: track.activeAlternativeId ?? '',
        clips: track.clips ?? [],
        alternatives: track.alternatives ?? [],
    });
    for (const clip of heldClips) {
        ids.push(clip.id);
    }
    for (const alternative of track.alternatives ?? []) {
        ids.push(alternative.id);
    }
    return ids;
}

export function trackUsesEntityId(track: Partial<Track>, id: string): boolean {
    return trackEntityIds(track).includes(id);
}
