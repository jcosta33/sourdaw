import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { type WarpState } from '../../models/WarpMarker';
import { addManualMarkerToState } from '../../models/WarpMarkerEdits';
import { getWarpState } from '../../stores/warpStates';

import { commitClipWarpState } from './commitClipWarpState';
import { readClipStartTempo } from './readClipStartTempo';

type AddManualWarpMarkerInput = { clipId: string; beat: number };

export function prepareManualWarpMarker(clipId: string, state: WarpState, warpedBeat: number): WarpState {
    const projectBaseTempo = transportStore.value?.tempo ?? defaultTransportState.tempo;
    return addManualMarkerToState(state, warpedBeat, projectBaseTempo, readClipStartTempo(clipId));
}

export function addManualWarpMarker({ clipId, beat }: AddManualWarpMarkerInput): Promise<void> {
    return commitClipWarpState(clipId, prepareManualWarpMarker(clipId, getWarpState(clipId), beat));
}
