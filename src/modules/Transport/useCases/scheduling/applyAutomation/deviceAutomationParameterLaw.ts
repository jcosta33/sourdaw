/** Which device parameters a lane may drive, and the range its value is held in. */

import {
    acceptsExternalPluginAutomationParameter,
    clampDeviceParameterValue,
    clampExternalPluginAutomationValue,
    getAutomationDeviceDescriptor,
    isDeviceParameterAutomatable,
} from '#/modules/Arrangement/useCases';

/**
 * Whether a lane is allowed to drive this parameter on this device.
 *
 * Key presence alone used to be the whole test, and the key is present for any
 * parameter a panel has ever written — so a lane the picker would refuse to
 * create drove the parameter at full range once it arrived from a preset, a
 * project file or a model action. The declared flag is now read here, where the
 * decision is actually made, rather than only where lanes are offered.
 *
 * An external plugin device is decided by its instance instead. Key presence
 * cannot decide it: such a device is created with an empty `parameterValues`
 * and gains a key only once something writes that parameter by hand, so this
 * rule would refuse every plugin lane until its parameter had already been
 * moved — and would then accept ids the plugin never declared, because no
 * descriptor answers for `external-plugin`.
 */
export function deviceAcceptsAutomationParameter(
    device: { type: string; parameterValues: Record<string, number>; externalInstanceId?: string },
    parameterId: string
): boolean {
    if (device.externalInstanceId !== undefined) {
        return acceptsExternalPluginAutomationParameter(device.externalInstanceId, parameterId);
    }

    if (device.parameterValues[parameterId] === undefined) {
        return false;
    }

    if (!isDeviceParameterAutomatable({ deviceType: device.type, paramId: parameterId })) {
        return false;
    }
    const descriptor = getAutomationDeviceDescriptor(device.type);
    return (
        descriptor === undefined ||
        descriptor.parameters.some((parameter) => parameter.id === parameterId && parameter.automatable)
    );
}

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
