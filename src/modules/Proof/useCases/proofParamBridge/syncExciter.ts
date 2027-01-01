import { getProofState } from '../../stores/proofStore';

import { sendProofParam } from './helpers';
import { proofParamCommit } from './proofParamCommit';

/** Send all exciter parameters to the engine. */
export function syncExciter(deviceId: string): void {
    const patch = getProofState(deviceId).patch;
    for (let i = 0; i < patch.excBands.length; i++) {
        const band = patch.excBands[i]!;
        sendProofParam(
            deviceId,
            `exc_band${i}_type`,
            band.type,
            proofParamCommit.heldRuntimeOwner(deviceId, `exc_band${i}_type`)
        );
        sendProofParam(
            deviceId,
            `exc_band${i}_drive`,
            band.drive,
            proofParamCommit.heldRuntimeOwner(deviceId, `exc_band${i}_drive`)
        );
        sendProofParam(
            deviceId,
            `exc_band${i}_blend`,
            band.blend,
            proofParamCommit.heldRuntimeOwner(deviceId, `exc_band${i}_blend`)
        );
        sendProofParam(
            deviceId,
            `exc_band${i}_enabled`,
            band.enabled ? 1 : 0,
            proofParamCommit.heldRuntimeOwner(deviceId, `exc_band${i}_enabled`)
        );
    }
}
