import { type CommittedLoopLayer, type CommittedLoopSlot } from '#/utils/loopStationProjectData';

import { type LoopLayer, type LoopSlot } from '../../stores/loopStationStore';

function describeCommittedLoopLayer({
    id,
    layerIndex,
    recordedAt,
    mixedOverdub,
}: LoopLayer): CommittedLoopLayer {
    const layer: CommittedLoopLayer = { id, layerIndex, recordedAt };
    if (mixedOverdub === true) {
        layer.mixedOverdub = true;
    }
    return layer;
}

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
    } = slot;
    const committed: CommittedLoopSlot = {
        id,
        trackId,
        row,
        column,
        lengthBeats,
        audioBufferId,
        layers: layers.map(describeCommittedLoopLayer),
        volume,
        quantize,
    };
    if (recordedBeatsPerBar !== undefined) {
        committed.recordedBeatsPerBar = recordedBeatsPerBar;
    }
    return committed;
}
