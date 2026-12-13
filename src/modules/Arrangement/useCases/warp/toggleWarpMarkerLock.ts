import { getStoredWarpState } from '../../stores/warpStates';

import { commitClipWarpState } from './commitClipWarpState';
import { toggleMarkerLockInState } from '../../models/WarpMarkerEdits';

export async function toggleWarpMarkerLock(clipId: string, markerId: string): Promise<void> {
    const current = getStoredWarpState(clipId);
    if (!current?.markers.some((marker) => marker.id === markerId)) {
        return;
    }
    await commitClipWarpState(clipId, toggleMarkerLockInState(current, markerId));
}
