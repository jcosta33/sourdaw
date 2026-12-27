import { derivedDeviceParameterValue as derivedValueByDeviceType } from '../models/LinkedParametersByDeviceType';

/** What an engine holds for `paramId` when a project saves no value for it, where a saved parameter sets it. */
export function derivedDeviceParameterValue(
    deviceType: string,
    paramId: string,
    savedValues: Readonly<Record<string, number>>
): number | undefined {
    return derivedValueByDeviceType(deviceType, paramId, savedValues);
}
