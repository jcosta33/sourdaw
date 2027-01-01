import { projectTrackFaderWithAdjustmentLayers } from '../adjustmentLayer/projectTrackFaderWithAdjustmentLayers';
import { readAudioEngine } from '../engineAccess/readAudioEngine';

export function setTrackPan(trackId: string, pan: number, projection?: 'with-adjustment-layers'): void {
    let appliedPan = pan;
    if (projection === 'with-adjustment-layers') {
        appliedPan = projectTrackFaderWithAdjustmentLayers(trackId, 'pan', pan);
    }
    readAudioEngine().setTrackPan(trackId, appliedPan);
}
