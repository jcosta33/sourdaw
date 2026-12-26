import { keptLinkedParameterValues } from '../models/LinkedParameterWrites';
import { type Device } from '../models/Track';

/** The `linkedValues` of a write of `paramId` that may not move what plays; nothing when it sets none. */
export function keptLinkedDeviceParameterValues(
    device: Readonly<Pick<Device, 'type' | 'parameterValues'>>,
    paramId: string
) {
    return keptLinkedParameterValues(device, paramId);
}
