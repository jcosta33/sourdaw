import { activeRecordingRef } from '#/modules/Arrangement/stores';
import { type stageRecordingTake } from '#/modules/Arrangement/useCases';

import { playheadWrapCountRef } from '../../stores/playheadWrapCountRef';

function resolveClosedMidiPassIndex(boundary: { planned?: boolean; laterClosedPasses?: number }): number {
    const countedPasses = playheadWrapCountRef.current - activeRecordingRef.startWrapCount;
    if (boundary.planned) {
        return countedPasses;
    }
    return countedPasses - 1 - (boundary.laterClosedPasses ?? 0);
}

export function applyMidiPassIdentity(input: {
    stagedTake: Parameters<typeof stageRecordingTake>[0];
    lane:
        | { takes: readonly { id: string; clipId: string; sourceOffsetBeats?: number; recordingPassIndex?: number }[] }
        | undefined;
    clipId: string;
    passIndex: number;
    boundary: { planned?: boolean; laterClosedPasses?: number };
}): void {
    input.stagedTake.recordingPassIndex = input.passIndex;
    // MIDI wraps stage only after the pass closes (at the sounded seam,
    // a late wrap, or a jump), so the wrap count names the closed pass
    // less any later passes closed on the same tick. If a pass take
    // already exists for that index, retime it instead of doubling it.
    // A late wrap that crossed several seams counted them all before
    // staging its passes in order, so the earlier ones close the
    // passes before the last counted.
    const closedPassIndex = resolveClosedMidiPassIndex(input.boundary);
    const stagedPassTake = input.lane?.takes.find(
        (take) =>
            take.clipId === input.clipId &&
            take.sourceOffsetBeats !== undefined &&
            take.recordingPassIndex === closedPassIndex
    );
    if (stagedPassTake) {
        input.stagedTake.replacedTakeId = stagedPassTake.id;
        input.stagedTake.recordingPassIndex = closedPassIndex;
    }
}
