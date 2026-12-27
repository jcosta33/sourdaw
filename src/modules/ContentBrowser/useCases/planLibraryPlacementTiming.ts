import { readConstantTempoInRange } from '#/modules/Transport/stores';
import { type SampleDragTiming } from '#/utils/sampleDragTiming';

type PlacementTimingPlan = {
    clipSourceTime?: {
        audioOffsetSeconds: 0;
        stretchMode: 'repitch';
        stretchRatio: number;
    };
    isCurrent: () => boolean;
};

const RAW_PLACEMENT: PlacementTimingPlan = { isCurrent: () => true };

export function planLibraryPlacementTiming(
    timing: SampleDragTiming | undefined,
    startBeat: number,
    durationBeats: number
): PlacementTimingPlan | null {
    if (timing?.mode !== 'sync') {
        return RAW_PLACEMENT;
    }
    const range = { fromBeat: startBeat, toBeat: startBeat + durationBeats };
    const tempo = readConstantTempoInRange(range);
    if (tempo === null) {
        return null;
    }
    return {
        clipSourceTime: { audioOffsetSeconds: 0, stretchMode: 'repitch', stretchRatio: tempo / timing.sourceBpm },
        isCurrent: () => readConstantTempoInRange(range) === tempo,
    };
}
