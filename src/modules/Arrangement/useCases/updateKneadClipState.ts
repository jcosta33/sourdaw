import { type ClipKneadState } from '../stores/trackStore';
import { updateClipInStoreIf } from '../stores/updateClipInStore';

/** Persist the projected Knead state on an eligible audio clip. */
export function updateKneadClipState(clipId: string, kneadState: ClipKneadState): boolean {
    return updateClipInStoreIf(clipId, (clip) => (clip.type === 'audio' ? { ...clip, kneadState } : null));
}
