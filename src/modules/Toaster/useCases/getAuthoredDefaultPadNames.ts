import { fromToasterKitState } from '../models/ToasterKitState';

import { createDefaultToasterDeviceState } from './createDefaultToasterDeviceState';

/** The pad names of the authored default Toaster kit, in pad order. */
export function getAuthoredDefaultPadNames(): string[] {
    return fromToasterKitState(createDefaultToasterDeviceState()).pads.map((pad) => pad.name);
}
