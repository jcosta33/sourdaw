import { linkedDeviceParameterValues as linkedValuesByDeviceType } from '../models/LinkedParametersByDeviceType';

/** The values `paramId` sets along with itself at `value`, in the order an engine takes them after it. */
export function linkedDeviceParameterValues(
    deviceType: string,
    paramId: string,
    value: number
): Readonly<Record<string, number>> {
    return linkedValuesByDeviceType(deviceType, paramId, value);
}
