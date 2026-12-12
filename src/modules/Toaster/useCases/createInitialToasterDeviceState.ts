import { BALANCED_TOASTER_VOICES, createDefaultKit } from '../models/ToasterKit';
import { toToasterKitState } from '../models/ToasterKitState';

/** The state written with a fresh Toaster, before any engine is launched. */
export function createInitialToasterDeviceState() {
    return toToasterKitState({ ...createDefaultKit(), voiceCalibration: BALANCED_TOASTER_VOICES });
}
