import { type Clip } from './trackStore';
import { updateClipInStoreIf } from './updateClipInStoreIf';

/** Replace an eligible clip through the shared Arrangement write path. */
export function updateClipInStore(clipId: string, updater: (clip: Clip) => Clip): boolean {
    return updateClipInStoreIf(clipId, updater);
}
