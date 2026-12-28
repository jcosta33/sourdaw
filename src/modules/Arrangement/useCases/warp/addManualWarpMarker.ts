import { addManualMarkerToState } from '../../models/WarpMarkerEdits';
import { getWarpState } from '../../stores/warpStates';

import { commitClipWarpState } from './commitClipWarpState';
import { readClipStartTempo } from './readClipStartTempo';

type AddManualWarpMarkerInput = { clipId: string; beat: number };

export function addManualWarpMarker({ clipId, beat }: AddManualWarpMarkerInput): Promise<void> {
    return commitClipWarpState(clipId, addManualMarkerToState(getWarpState(clipId), beat, readClipStartTempo(clipId)));
}
