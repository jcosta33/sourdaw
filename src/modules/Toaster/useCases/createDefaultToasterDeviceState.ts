import { createDefaultKit, with808ResonatorTuning, withDefaultCymbalArticulation } from '../models/ToasterKit';
import { toToasterKitState } from '../models/ToasterKitState';
import { createAuthoredPercussionPair } from '../models/toasterPercussionVoicings';

/** State for an explicit device creation. Existing devices can have no chunk. */
export function createDefaultToasterDeviceState(): ReturnType<typeof toToasterKitState> {
    const kit = createDefaultKit();
    return toToasterKitState(
        with808ResonatorTuning({
            ...kit,
            modalVoicing: 'named',
            pads: [...kit.pads.slice(0, -2).map(withDefaultCymbalArticulation), ...createAuthoredPercussionPair()],
        })
    );
}
