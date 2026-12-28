import { type CompRegion, type TakeLane } from '../../models/TakeLane';
import { type Clip } from '../../models/Track';

export function resolveEffectiveCompRegions(
    lane: Pick<TakeLane, 'activeCompRegions' | 'takes'>,
    clips: readonly Clip[]
): CompRegion[] {
    if (lane.activeCompRegions.length > 0) {
        return lane.activeCompRegions;
    }
    const clipsById = new Map(clips.map((clip) => [clip.id, clip]));
    const selectedTakes = lane.takes.filter((take) => {
        if (!take.selected || take.endBeat <= take.startBeat) {
            return false;
        }
        const sourceClip = clipsById.get(take.clipId);
        return sourceClip !== undefined && sourceClip.startBeat < take.endBeat && sourceClip.endBeat > take.startBeat;
    });
    const sortedTakes = selectedTakes.sort((left, right) => left.startBeat - right.startBeat);
    return sortedTakes.map((take) => ({ startBeat: take.startBeat, endBeat: take.endBeat, takeId: take.id }));
}
