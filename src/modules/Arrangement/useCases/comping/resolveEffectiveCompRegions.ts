import { type CompRegion, type TakeLane } from '../../models/TakeLane';

export function resolveEffectiveCompRegions(lane: Pick<TakeLane, 'activeCompRegions' | 'takes'>): CompRegion[] {
    if (lane.activeCompRegions.length > 0) {
        return lane.activeCompRegions;
    }
    return lane.takes
        .filter((take) => take.selected && take.endBeat > take.startBeat)
        .sort((left, right) => left.startBeat - right.startBeat)
        .map((take) => ({ startBeat: take.startBeat, endBeat: take.endBeat, takeId: take.id }));
}
