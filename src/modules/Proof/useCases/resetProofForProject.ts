import { proofStore } from '../stores/proofStore';

import { proofParamCommit } from './proofParamBridge/proofParamCommit';
import {
    proofLimiterCeilingProjection,
    proofLimiterLookaheadProjection,
} from './proofParamBridge/reconcileProofLimiterCeiling';
import { proofPatchProjection } from './proofParamBridge/reconcileProofPatch';

/**
 * End every Proof instance at a project switch, so no device state from the
 * previous project leaks into a same-id device of the next one (§13.1).
 */
export function resetProofForProject(): void {
    proofLimiterCeilingProjection.reset();
    proofLimiterLookaheadProjection.reset();
    proofPatchProjection.reset();
    proofParamCommit.reset();
    proofStore.set({});
}
