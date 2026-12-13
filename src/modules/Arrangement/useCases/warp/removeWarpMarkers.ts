import { getWarpState } from '../../stores/warpStates';

import { commitClipWarpState } from './commitClipWarpState';
import { removeMarkersFromState } from '../../models/WarpMarkerEdits';

/** Removes every named marker in one action, so one Undo restores them all. */
export function removeWarpMarkers(clipId: string, markerIds: readonly string[]): Promise<void> {
    return commitClipWarpState(clipId, removeMarkersFromState(getWarpState(clipId), markerIds));
}
