import { composeTrackFaderAdjustment, type TrackFaderControl } from '../../models/TrackFaderAdjustment';

import { sharedAdjustmentLayerApplierState } from './sharedAdjustmentLayerApplierState';

export function projectTrackFaderWithAdjustmentLayers(
    trackId: string,
    control: TrackFaderControl,
    base: number
): number {
    const state = sharedAdjustmentLayerApplierState.singleton;
    if (!state) {
        return base;
    }

    const overridesByTrack = control === 'gain' ? state.gainOverridesByTrack : state.panOverridesByTrack;
    return composeTrackFaderAdjustment(control, base, overridesByTrack.get(trackId));
}
