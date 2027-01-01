import { type Track } from '#/modules/Arrangement/stores';

import { type OfflineDeviceAutomationLaw } from '../../repositories/offlineScheduler/automationScheduling';
import { type offlineDeviceParameterLawState } from '../../repositories/offlineScheduler/offlineDeviceParameterLawState';
import { engineParameterAdmissionRegistry } from '../engineParameterAdmissionRegistry';

type OfflineDeviceParameterLaw = Pick<
    typeof offlineDeviceParameterLawState,
    'isAutomatable' | 'clampValue' | 'quantiseValue'
>;

/**
 * Arrangement's device-parameter law over one track's devices, as injected at the composition root (the audio
 * engine may not import it). Device lanes and the built-in synth's lanes are both decided by it.
 */
export function createOfflineDeviceAutomationLaw(
    devices: Track['devices'],
    parameterLaw: OfflineDeviceParameterLaw
): OfflineDeviceAutomationLaw {
    return {
        acceptsAutomation: ({ deviceId, deviceType, parameterId }) => {
            const isAutomatable = parameterLaw.isAutomatable;
            if (!isAutomatable) {
                return false;
            }
            const device = devices.find((candidate) => candidate.id === deviceId);
            if (!device || engineParameterAdmissionRegistry.resolveAutomation(device)?.[parameterId] === undefined) {
                return false;
            }
            return isAutomatable({ deviceType, paramId: parameterId });
        },
        clampValue: ({ deviceType, paramId, value }) =>
            parameterLaw.clampValue?.({ deviceType, paramId, value }) ?? value,
        // The declared *type*, applied to the emitted value only. Without it the bounce rendered the slew's
        // continuous filter state for a parameter the monitor delivers as an integer — a lane on
        // `bacteria/bitDepth` played 16, 14, 13, 12 and bounced 14.4, 13.44, 12.864.
        quantiseValue: ({ deviceType, paramId, value }) =>
            parameterLaw.quantiseValue?.({ deviceType, paramId, value }) ?? value,
    };
}
