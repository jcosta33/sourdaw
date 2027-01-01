import { type Clip } from '../../models/Track';
import { updateClipInStore } from '../../stores/updateClipInStore';

/**
 * Update a single clip by id across all tracks.
 *
 * Delegates to the store's single implementation so a behaviour change cannot
 * silently miss this entry point.
 */
export function updateClip(clipId: string, updater: (clip: Clip) => Clip): boolean {
    return updateClipInStore(clipId, updater);
}
