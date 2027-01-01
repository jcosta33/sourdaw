import { getProofState } from '../../stores/proofStore';

import { sendProofParam } from './helpers';
import { proofParamCommit } from './proofParamCommit';

/** Send all dynamics band parameters to the engine. */
export function syncDynBands(deviceId: string): void {
    const patch = getProofState(deviceId).patch;
    for (let i = 0; i < 3; i++) {
        sendProofParam(
            deviceId,
            `dyn_xover${i}`,
            patch.dynCrossoverFreqs[i]!,
            proofParamCommit.heldRuntimeOwner(deviceId, `dyn_xover${i}`)
        );
    }
    for (let i = 0; i < patch.dynBands.length; i++) {
        const band = patch.dynBands[i]!;
        sendProofParam(
            deviceId,
            `dyn_band${i}_threshold`,
            band.threshold,
            proofParamCommit.heldRuntimeOwner(deviceId, `dyn_band${i}_threshold`)
        );
        sendProofParam(
            deviceId,
            `dyn_band${i}_ratio`,
            band.ratio,
            proofParamCommit.heldRuntimeOwner(deviceId, `dyn_band${i}_ratio`)
        );
        sendProofParam(
            deviceId,
            `dyn_band${i}_attack`,
            band.attack,
            proofParamCommit.heldRuntimeOwner(deviceId, `dyn_band${i}_attack`)
        );
        sendProofParam(
            deviceId,
            `dyn_band${i}_release`,
            band.release,
            proofParamCommit.heldRuntimeOwner(deviceId, `dyn_band${i}_release`)
        );
        sendProofParam(
            deviceId,
            `dyn_band${i}_knee`,
            band.knee,
            proofParamCommit.heldRuntimeOwner(deviceId, `dyn_band${i}_knee`)
        );
        sendProofParam(
            deviceId,
            `dyn_band${i}_makeup`,
            band.makeup,
            proofParamCommit.heldRuntimeOwner(deviceId, `dyn_band${i}_makeup`)
        );
        sendProofParam(
            deviceId,
            `dyn_band${i}_auto_makeup`,
            band.autoMakeup ? 1 : 0,
            proofParamCommit.heldRuntimeOwner(deviceId, `dyn_band${i}_auto_makeup`)
        );
        sendProofParam(
            deviceId,
            `dyn_band${i}_bypass`,
            band.bypassed ? 1 : 0,
            proofParamCommit.heldRuntimeOwner(deviceId, `dyn_band${i}_bypass`)
        );
    }
}
