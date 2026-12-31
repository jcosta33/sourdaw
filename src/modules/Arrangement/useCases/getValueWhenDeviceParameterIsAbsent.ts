import { valueWhenParameterIsAbsent } from '../models/ValueWhenParameterIsAbsent';

type GetValueWhenDeviceParameterIsAbsentInput = {
    deviceType: string;
    paramId: string;
    savedValues: Record<string, number>;
};

/** What a device plays for `paramId` while its project saves no value for it. */
export function getValueWhenDeviceParameterIsAbsent({
    deviceType,
    paramId,
    savedValues,
}: GetValueWhenDeviceParameterIsAbsentInput): number | undefined {
    return valueWhenParameterIsAbsent({ type: deviceType, parameterValues: savedValues }, paramId);
}
