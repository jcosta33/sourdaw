import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { type WarpState } from '../../models/WarpMarker';
import { addManualMarkerToState } from '../../models/WarpMarkerEdits';

import { readClipStartTempo } from './readClipStartTempo';

export function prepareManualWarpMarker(clipId: string, state: WarpState, warpedBeat: number): WarpState {
    const projectBaseTempo = transportStore.value?.tempo ?? defaultTransportState.tempo;
    return addManualMarkerToState(state, warpedBeat, projectBaseTempo, readClipStartTempo(clipId));
}
