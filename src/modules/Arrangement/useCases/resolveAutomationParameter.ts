import { getDeviceAutomationParameterId, resolveDeviceAutomationTargetIndex } from '#/utils/automationDeviceTarget';

import { isDeviceParameterAutomatable } from '../models/DeviceParameterLaw';
import { type DeviceParameter } from '../models/DeviceParameterTypes';

import { acceptsExternalPluginAutomationParameter } from './acceptsExternalPluginAutomationParameter';
import { getAutomationDeviceDescriptor } from './getAutomationDeviceDescriptor';
import { getTrackById } from './getTrackById';

type AutomationTargetDevice = { type: string; externalInstanceId?: string };

type AutomationParameterTarget = {
    trackId: string;
    parameterTargetId: string;
};

/**
 * Whether a curve may drive this parameter on this device.
 *
 * An external plugin instance is held to the parameter list it published,
 * because the permissive "no declared contract" branch of
 * `isDeviceParameterAutomatable` would otherwise accept any id at all —
 * including one the plugin does not have.
 */
function acceptsAutomationParameter(device: AutomationTargetDevice, parameterId: string): boolean {
    if (device.externalInstanceId !== undefined) {
        return acceptsExternalPluginAutomationParameter(device.externalInstanceId, parameterId);
    }

    const descriptor = getAutomationDeviceDescriptor(device.type);
    return isDeviceParameterAutomatable({ deviceType: descriptor?.id ?? device.type, paramId: parameterId });
}

/**
 * The descriptor parameter an automation target addresses, resolved through
 * the same canonical, legacy and ambiguity rules for every caller.
 */
export function resolveAutomationParameter({
    trackId,
    parameterTargetId,
}: AutomationParameterTarget): DeviceParameter | null {
    const track = getTrackById(trackId);
    const parameterId = getDeviceAutomationParameterId(parameterTargetId);
    if (!track || !parameterId) {
        return null;
    }

    const deviceIndex = resolveDeviceAutomationTargetIndex(
        parameterTargetId,
        track.devices,
        acceptsAutomationParameter
    );
    const device = track.devices[deviceIndex];
    if (!device) {
        return null;
    }

    return (
        getAutomationDeviceDescriptor(device.type, device.externalInstanceId)?.parameters.find(
            (candidate) => candidate.id === parameterId
        ) ?? null
    );
}
