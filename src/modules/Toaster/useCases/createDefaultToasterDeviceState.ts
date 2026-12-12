import { BALANCED_TOASTER_VOICES, createDefaultKit, with808ResonatorTuning } from '../models/ToasterKit';
import { toToasterKitState } from '../models/ToasterKitState';

/** State for an explicit device creation. Existing devices can have no chunk. */
export function createDefaultToasterDeviceState(): ReturnType<typeof toToasterKitState> {
    const kit = with808ResonatorTuning({
        ...createDefaultKit(),
        modalVoicing: 'named',
        voiceCalibration: BALANCED_TOASTER_VOICES,
    });
    return toToasterKitState(kit);
}
