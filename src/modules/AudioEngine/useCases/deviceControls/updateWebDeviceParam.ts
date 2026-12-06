import { writeWebDeviceParam } from './writeWebDeviceParam';

type UpdateWebDeviceParamInput = {
    trackId: string;
    deviceId: string;
    paramId: string;
    value: number;
    runtimeOwner?: symbol;
};

/**
 * Apply one project device parameter to the Web Audio fallback node only,
 * clamping through the declared range law without touching the native engine.
 */
export function updateWebDeviceParam({
    trackId,
    deviceId,
    paramId,
    value,
    runtimeOwner,
}: UpdateWebDeviceParamInput): void {
    writeWebDeviceParam({ trackId, deviceId, paramId, value }, runtimeOwner);
}
