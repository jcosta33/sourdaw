import {
    BALANCED_TOASTER_VOICES,
    createDefaultKit,
    with808ResonatorTuning,
    withAuthoredDefaultPadVoicing,
} from '../models/ToasterKit';
import { toToasterKitState } from '../models/ToasterKitState';

/** State for an explicit device creation. Existing devices can have no chunk. */
export function createDefaultToasterDeviceState(): ReturnType<typeof toToasterKitState> {
    const kit = createDefaultKit();
    return toToasterKitState(
        with808ResonatorTuning({
            ...kit,
            modalVoicing: 'named',
            voiceCalibration: BALANCED_TOASTER_VOICES,
            percussionShaping: true,
            pads: kit.pads.map(withAuthoredDefaultPadVoicing),
        })
    );
}
