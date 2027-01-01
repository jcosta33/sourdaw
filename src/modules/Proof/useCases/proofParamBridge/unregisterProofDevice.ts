import { clearProofLoudnessHistory } from '../../stores/proofLoudnessHistory';

import { bridges } from './helpers';
import { proofParamCommit } from './proofParamCommit';
import { proofLimiterCeilingProjection, proofLimiterLookaheadProjection } from './reconcileProofLimiterCeiling';
import { proofPatchProjection } from './reconcileProofPatch';

export function unregisterProofDevice(deviceId: string): void {
    proofParamCommit.cancelHeld(deviceId);
    proofLimiterCeilingProjection.stop(deviceId);
    proofLimiterLookaheadProjection.stop(deviceId);
    proofPatchProjection.stop(deviceId);
    bridges.delete(deviceId);
    // The loudness history outlives the panel on purpose (a desk-level switch
    // unmounts the graph), so the device going away is what bounds it.
    clearProofLoudnessHistory(deviceId);
}
