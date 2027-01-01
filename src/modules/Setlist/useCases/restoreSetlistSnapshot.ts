import { sanitizeSetlistState, setlistStore } from '../stores/setlistStore';

/**
 * Replace the setlist store with a loaded project's snapshot, sanitizing
 * malformed inputs and resetting the runtime playback cursor to `0`.
 */
export function restoreSetlistSnapshot(snapshot: unknown): void {
    setlistStore.set(sanitizeSetlistState(snapshot));
}
