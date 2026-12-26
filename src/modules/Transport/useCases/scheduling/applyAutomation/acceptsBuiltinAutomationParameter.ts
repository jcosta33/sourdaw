import { getAutomationDeviceDescriptor, isDeviceParameterAutomatable } from '#/modules/Arrangement/useCases';

export function acceptsBuiltinAutomationParameter(
    device: { type: string; parameterValues: Record<string, number> },
    id: string
): boolean {
    if (device.parameterValues[id] === undefined) {
        return false;
    }

    if (!isDeviceParameterAutomatable({ deviceType: device.type, paramId: id })) {
        return false;
    }
    const descriptor = getAutomationDeviceDescriptor(device.type);
    return (
        descriptor === undefined ||
        descriptor.parameters.some((parameter) => parameter.id === id && parameter.automatable)
    );
}
