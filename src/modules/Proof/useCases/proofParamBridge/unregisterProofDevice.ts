import { clearProofLoudnessHistory } from '../../stores/proofLoudnessHistory';

import { bridges } from './helpers';
import { proofLimiterCeilingProjection, proofLimiterLookaheadProjection } from './reconcileProofLimiterCeiling';

export function unregisterProofDevice(deviceId: string): void {
    proofLimiterCeilingProjection.stop(deviceId);
    proofLimiterLookaheadProjection.stop(deviceId);
    bridges.delete(deviceId);
    // The loudness history outlives the panel on purpose (a desk-level switch
    // unmounts the graph), so the device going away is what bounds it.
    clearProofLoudnessHistory(deviceId);
}
