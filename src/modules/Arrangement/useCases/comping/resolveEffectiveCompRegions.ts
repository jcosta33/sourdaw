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
    const regions: CompRegion[] = [];
    for (const take of lane.takes) {
        if (!take.selected || take.endBeat <= take.startBeat) {
            continue;
        }
        const sourceClip = clipsById.get(take.clipId);
        if (sourceClip === undefined) {
            continue;
        }
        const startBeat = Math.max(take.startBeat, sourceClip.startBeat);
        const endBeat = Math.min(take.endBeat, sourceClip.endBeat);
        if (startBeat >= endBeat) {
            continue;
        }
        regions.push({ startBeat, endBeat, takeId: take.id });
    }
    return regions.sort((left, right) => left.startBeat - right.startBeat);
}
