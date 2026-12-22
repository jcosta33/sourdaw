import { clampDeviceParameterValue, clampExternalPluginAutomationValue } from '#/modules/Arrangement/useCases';

/**
 * Hold the value about to be delivered inside the range its owner declared.
 *
 * Which side declares it is the whole of the split: a builtin device's range
 * lives in its static descriptor, and a hosted plugin instance publishes its
 * own. `clampDeviceParameterValue` reads descriptors only, so handing it an
 * external plugin device returns the value untouched — the family has no
 * descriptor to resolve — and the lane would deliver whatever the curve asked
 * for.
 */
export function clampToDeclaredParameterRange(
    device: { type: string; externalInstanceId?: string },
    paramId: string,
    value: number
): number {
    if (device.externalInstanceId !== undefined) {
        return clampExternalPluginAutomationValue({
            externalInstanceId: device.externalInstanceId,
            parameterId: paramId,
            value,
        });
    }

    return clampDeviceParameterValue({ deviceType: device.type, paramId, value });
}
