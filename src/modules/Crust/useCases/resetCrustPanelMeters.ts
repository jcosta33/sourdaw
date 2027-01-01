import { resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';
import { updateDeviceParam } from '#/modules/AudioEngine/useCases';

import { CRUST_PARAM_IDS } from '../models/CrustParamIds';
import { resetCrustMeters } from '../stores/crustStore';

/**
 * Reset one Crust instance's held meter readings. The device id scopes the
 * reset to the panel that pressed it — resetting a shared slot cleared every
 * running instance's readouts (#3672).
 */
export function resetCrustPanelMeters(deviceId: string): void {
    resetCrustMeters(deviceId);

    const target = resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return;
    }

    updateDeviceParam(target.trackId, target.deviceId, CRUST_PARAM_IDS.resetLoudness, 1);
}
