import { takeLaneStore } from '../../stores/takeLaneStore';

import { reconcileTransitionBaseGaps } from '../comping/reconcileTakeReKeySources';

import { timeOperationStateCodec } from './timeOperationStateCodec';
import { type TakeLaneTransitionPlan } from './takeLaneTransitionPlan';

export function takeLaneSourcesAndTakesAreStillPrepared(plan: TakeLaneTransitionPlan | null): boolean {
    if (!plan) {
        return true;
    }
    const lanes = takeLaneStore.value?.lanes ?? [];
    const direction = plan.appliedEffect === 'restore' ? 'restore' : 'apply';
    function replayFacets(take: NonNullable<TakeLaneTransitionPlan['reKeyedLanes']>[number]['takesBefore'][number]) {
        return Object.fromEntries(
            Object.entries(take).filter(([key, value]) => key !== 'selected' && value !== undefined)
        );
    }
    return (plan.reKeyedLanes ?? []).every((transition) => {
        const owner = lanes.find((lane) => lane.id === transition.laneId || lane.trackId === transition.trackId);
        const from = direction === 'restore' ? transition.takesAfter : transition.takesBefore;
        const to = direction === 'restore' ? transition.takesBefore : transition.takesAfter;
        const toById = new Map(to.map((take) => [take.id, take]));
        const reserved = new Map(to.map((take) => [take.id, take.clipId]));
        for (const take of from) {
            reserved.set(take.id, take.clipId);
        }
        return (
            reconcileTransitionBaseGaps(
                owner ?? { id: transition.laneId, trackId: transition.trackId, takes: [], activeCompRegions: [] },
                transition,
                direction
            ) !== null &&
            lanes.every((lane) => lane.id !== transition.laneId || lane.trackId === transition.trackId) &&
            lanes.every((lane) =>
                lane.takes.every(
                    (take) => !reserved.has(take.id) || (lane === owner && take.clipId === reserved.get(take.id))
                )
            ) &&
            from.every((source) => {
                const target = toById.get(source.id);
                if (target && timeOperationStateCodec.valuesEqual(replayFacets(source), replayFacets(target))) {
                    return true;
                }
                const live = owner?.takes.find((take) => take.id === source.id);
                return !live || timeOperationStateCodec.valuesEqual(replayFacets(live), replayFacets(source));
            })
        );
    });
}
