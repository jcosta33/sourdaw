import { type CommittedLoopSlot } from '#/utils/loopStationProjectData';

import { type LoopSlot } from '../../stores/loopStationStore';

export function describeCommittedLoopSlot(slot: LoopSlot): CommittedLoopSlot | undefined {
    if (!slot.audioBufferId || slot.layers.length === 0) {
        return undefined;
    }
    const {
        id,
        trackId,
        row,
        column,
        lengthBeats,
        recordedBeatsPerBar,
        audioBufferId,
        layers,
        volume,
        quantize,
        fadeBeats,
    } = slot;
    const committed: CommittedLoopSlot = {
        id,
        trackId,
        row,
        column,
        lengthBeats,
        audioBufferId,
        layers,
        volume,
        quantize,
        fadeBeats,
    };
    if (recordedBeatsPerBar !== undefined) {
        committed.recordedBeatsPerBar = recordedBeatsPerBar;
    }
    return committed;
}
