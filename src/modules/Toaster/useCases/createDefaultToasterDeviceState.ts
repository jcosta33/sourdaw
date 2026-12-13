import {
    BALANCED_TOASTER_VOICES,
    createDefaultKit,
    with808ResonatorTuning,
    withAuthoredDefaultPadVoicing,
} from '../models/ToasterKit';
import { toToasterKitState } from '../models/ToasterKitState';
import { createAuthoredPercussionPair } from '../models/ToasterPercussionVoicings';

/** State for an explicit device creation. Existing devices can have no chunk. */
export function createDefaultToasterDeviceState(): ReturnType<typeof toToasterKitState> {
    const kit = createDefaultKit();
    return toToasterKitState(
        with808ResonatorTuning({
            ...kit,
            modalVoicing: 'named',
            voiceCalibration: BALANCED_TOASTER_VOICES,
            percussionShaping: true,
            pads: [...kit.pads.slice(0, -2).map(withAuthoredDefaultPadVoicing), ...createAuthoredPercussionPair()],
        })
    );
}
