import { resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';

import { ditherModeToInt } from '../../services/ditherModeToInt';
import { getProofState } from '../../stores/proofStore';

import { sendProofParam } from './helpers';
import { proofParamCommit } from './proofParamCommit';
import {
    CEILING_PARAMETER,
    LOOKAHEAD_PARAMETER,
    proofLimiterCeilingProjection,
    proofLimiterLookaheadProjection,
} from './reconcileProofLimiterCeiling';
import { rehydrateRestoredPatch } from './rehydrateRestoredPatch';
import { sendProofChainOrder } from './sendProofChainOrder';
import { syncDynBands } from './syncDynBands';
import { syncEqBands } from './syncEqBands';
import { syncExciter } from './syncExciter';
import { syncImager } from './syncImager';

function syncLimiterParameter(
    deviceId: string,
    parameterId: string,
    projection: typeof proofLimiterCeilingProjection,
    displayed: number
): void {
    const receipt = projection.get(deviceId)?.valueForSync?.(displayed);
    sendProofParam(deviceId, parameterId, receipt?.value ?? displayed, receipt?.runtimeOwner);
}

/** Send full patch to engine (e.g., after preset load). */
export function syncFullPatch(deviceId: string): void {
    const target = resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return;
    }

    rehydrateRestoredPatch(deviceId);

    const state = getProofState(deviceId);
    const patch = state.patch;

    // A/B compare (dry/wet at the chain head) is runtime state, not a saved
    // patch field, but the engine head must be re-established on a full sync
    // (e.g. preset load) or the chip and the audio fall out of agreement.
    sendProofParam(deviceId, 'ab_bypass', state.abBypass ? 1 : 0);
    sendProofParam(deviceId, 'input_gain', patch.inputGain, proofParamCommit.heldRuntimeOwner(deviceId, 'input_gain'));
    sendProofParam(
        deviceId,
        'output_gain',
        patch.outputGain,
        proofParamCommit.heldRuntimeOwner(deviceId, 'output_gain')
    );
    sendProofParam(
        deviceId,
        'eq_bypass',
        patch.eqBypassed ? 1 : 0,
        proofParamCommit.heldRuntimeOwner(deviceId, 'eq_bypass')
    );
    sendProofParam(
        deviceId,
        'dyn_bypass',
        patch.dynBypassed ? 1 : 0,
        proofParamCommit.heldRuntimeOwner(deviceId, 'dyn_bypass')
    );
    sendProofParam(
        deviceId,
        'img_bypass',
        patch.imgBypassed ? 1 : 0,
        proofParamCommit.heldRuntimeOwner(deviceId, 'img_bypass')
    );
    sendProofParam(
        deviceId,
        'exc_bypass',
        patch.excBypassed ? 1 : 0,
        proofParamCommit.heldRuntimeOwner(deviceId, 'exc_bypass')
    );
    sendProofParam(
        deviceId,
        'lim_bypass',
        patch.limBypassed ? 1 : 0,
        proofParamCommit.heldRuntimeOwner(deviceId, 'lim_bypass')
    );
    syncLimiterParameter(deviceId, CEILING_PARAMETER, proofLimiterCeilingProjection, patch.limCeiling);
    sendProofParam(
        deviceId,
        'lim_release',
        patch.limRelease,
        proofParamCommit.heldRuntimeOwner(deviceId, 'lim_release')
    );
    syncLimiterParameter(deviceId, LOOKAHEAD_PARAMETER, proofLimiterLookaheadProjection, patch.limLookahead);
    sendProofParam(
        deviceId,
        'dither_mode',
        ditherModeToInt(patch.ditherMode),
        proofParamCommit.heldRuntimeOwner(deviceId, 'dither_mode')
    );
    sendProofParam(
        deviceId,
        'dither_bits',
        patch.ditherBits,
        proofParamCommit.heldRuntimeOwner(deviceId, 'dither_bits')
    );

    syncEqBands(deviceId);
    syncDynBands(deviceId);
    syncImager(deviceId);
    syncExciter(deviceId);

    sendProofChainOrder(deviceId, patch.chainOrder);
}
