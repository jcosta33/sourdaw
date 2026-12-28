import { getDeviceAutomationParameterId, resolveDeviceAutomationTargetIndex } from '#/utils/automationDeviceTarget';

import { type Device } from '../models/Track';

import { getAutomationDeviceDescriptor } from './getAutomationDeviceDescriptor';

/** The owner-authored reason a curve or modulator cannot drive this parameter, when one is declared. */
function getAutomationUnavailableReason(
    deviceType: string,
    paramId: string,
    externalInstanceId?: string
): string | undefined {
    const parameter = getAutomationDeviceDescriptor(deviceType, externalInstanceId)?.parameters.find(
        (candidate) => candidate.id === paramId
    );
    return parameter && !parameter.automatable ? parameter.automationUnavailableReason : undefined;
}

/** Resolve a stored target with the same canonical, legacy and ambiguity rules as automation admission. */
export function getDeviceAutomationUnavailableReason(
    parameterTargetId: string,
    devices: readonly Pick<Device, 'id' | 'type' | 'externalInstanceId'>[]
): string | undefined {
    const paramId = getDeviceAutomationParameterId(parameterTargetId);
    if (!paramId) {
        return undefined;
    }
    const deviceIndex = resolveDeviceAutomationTargetIndex(parameterTargetId, devices, (device, candidateId) => {
        return (
            getAutomationDeviceDescriptor(device.type, device.externalInstanceId)?.parameters.some(
                (parameter) => parameter.id === candidateId
            ) ?? false
        );
    });
    const device = devices[deviceIndex];
    return device ? getAutomationUnavailableReason(device.type, paramId, device.externalInstanceId) : undefined;
}
