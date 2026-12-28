import { type CompRegion, type TakeLane } from '../../models/TakeLane';
import { type Clip } from '../../models/Track';

export function resolveEffectiveCompRegions(
    lane: Pick<TakeLane, 'activeCompRegions' | 'takes'>,
    clips: readonly Clip[]
): CompRegion[] {
    if (lane.activeCompRegions.length > 0) {
        return lane.activeCompRegions;
    }
    const clipIds = new Set(clips.map((clip) => clip.id));
    const selectedTakes = lane.takes.filter(
        (take) => take.selected && take.endBeat > take.startBeat && clipIds.has(take.clipId)
    );
    const sortedTakes = selectedTakes.sort((left, right) => left.startBeat - right.startBeat);
    return sortedTakes.map((take) => ({ startBeat: take.startBeat, endBeat: take.endBeat, takeId: take.id }));
}
