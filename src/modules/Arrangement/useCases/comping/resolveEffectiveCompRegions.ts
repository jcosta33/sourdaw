import { type CompRegion, type TakeLane } from '../../models/TakeLane';

export function resolveEffectiveCompRegions(lane: Pick<TakeLane, 'activeCompRegions' | 'takes'>): CompRegion[] {
    if (lane.activeCompRegions.length > 0) {
        return lane.activeCompRegions;
    }
    const selectedTakes = lane.takes.filter((take) => take.selected && take.endBeat > take.startBeat);
    const sortedTakes = selectedTakes.sort((left, right) => left.startBeat - right.startBeat);
    return sortedTakes.map((take) => ({ startBeat: take.startBeat, endBeat: take.endBeat, takeId: take.id }));
}
