import { getWarpState } from '../../stores/warpStates';

import { commitClipWarpState } from './commitClipWarpState';
import { prepareManualWarpMarker } from './prepareManualWarpMarker';

type AddManualWarpMarkerInput = { clipId: string; beat: number };

export function addManualWarpMarker({ clipId, beat }: AddManualWarpMarkerInput): Promise<void> {
    return commitClipWarpState(clipId, prepareManualWarpMarker(clipId, getWarpState(clipId), beat));
}
