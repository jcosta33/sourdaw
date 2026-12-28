import { persistDeviceParam } from '../../../stores/persistDeviceParam';

export function persistBridgedDeviceParameter(deviceId: string, paramId: string, value: number): void {
    persistDeviceParam(deviceId, paramId, value);
}
