import { getProofState } from '../../stores/proofStore';

import { sendProofParam } from './helpers';
import { proofParamCommit } from './proofParamCommit';

/** Send all EQ band parameters to the engine. */
export function syncEqBands(deviceId: string): void {
    const patch = getProofState(deviceId).patch;
    for (let i = 0; i < patch.eqBands.length; i++) {
        const band = patch.eqBands[i]!;
        sendProofParam(
            deviceId,
            `eq_band${i}_freq`,
            band.freq,
            proofParamCommit.heldRuntimeOwner(deviceId, `eq_band${i}_freq`)
        );
        sendProofParam(
            deviceId,
            `eq_band${i}_gain`,
            band.gain,
            proofParamCommit.heldRuntimeOwner(deviceId, `eq_band${i}_gain`)
        );
        sendProofParam(deviceId, `eq_band${i}_q`, band.q, proofParamCommit.heldRuntimeOwner(deviceId, `eq_band${i}_q`));
        sendProofParam(
            deviceId,
            `eq_band${i}_type`,
            band.type,
            proofParamCommit.heldRuntimeOwner(deviceId, `eq_band${i}_type`)
        );
        sendProofParam(
            deviceId,
            `eq_band${i}_channel`,
            band.channel,
            proofParamCommit.heldRuntimeOwner(deviceId, `eq_band${i}_channel`)
        );
        sendProofParam(
            deviceId,
            `eq_band${i}_enabled`,
            band.enabled ? 1 : 0,
            proofParamCommit.heldRuntimeOwner(deviceId, `eq_band${i}_enabled`)
        );
    }
}
