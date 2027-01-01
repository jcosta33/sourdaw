import { projectTrackFaderWithAdjustmentLayers } from '../adjustmentLayer/projectTrackFaderWithAdjustmentLayers';
import { readAudioEngine } from '../engineAccess/readAudioEngine';

export function setTrackGain(trackId: string, gain: number, projection?: 'with-adjustment-layers'): void {
    let appliedGain = gain;
    if (projection === 'with-adjustment-layers') {
        appliedGain = projectTrackFaderWithAdjustmentLayers(trackId, 'gain', gain);
    }
    readAudioEngine().setTrackGain(trackId, appliedGain);
}
