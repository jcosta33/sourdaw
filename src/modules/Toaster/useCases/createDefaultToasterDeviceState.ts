import { createDefaultKit, with808ResonatorTuning } from '../models/ToasterKit';
import { toToasterKitState } from '../models/ToasterKitState';

/** State for an explicit device creation. Existing devices can have no chunk. */
export function createDefaultToasterDeviceState(): ReturnType<typeof toToasterKitState> {
    return toToasterKitState(
        with808ResonatorTuning({ ...createDefaultKit(), modalVoicing: 'named', percussionShaping: true })
    );
}
