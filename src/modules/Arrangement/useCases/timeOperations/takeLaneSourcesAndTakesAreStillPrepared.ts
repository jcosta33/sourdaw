import { takeLaneStore } from '../../stores/takeLaneStore';

import { reconcileTransitionBaseGaps } from '../comping/reconcileTakeReKeySources';
import { projectReplayFacets } from '../comping/replayFacetProjection';

import { timeOperationStateCodec } from './timeOperationStateCodec';
import { type TakeLaneTransitionPlan } from './takeLaneTransitionPlan';

function reservedTakesOwnedByLane(
    lanes: NonNullable<typeof takeLaneStore.value>['lanes'],
    owner: NonNullable<typeof takeLaneStore.value>['lanes'][number] | undefined,
    reserved: ReadonlyMap<string, string>
): boolean {
    return lanes.every((lane) =>
        lane.takes.every((take) => !reserved.has(take.id) || (lane === owner && take.clipId === reserved.get(take.id)))
    );
}

function transitionTakesAreUnchanged(
    from: NonNullable<TakeLaneTransitionPlan['reKeyedLanes']>[number]['takesBefore'],
    to: NonNullable<TakeLaneTransitionPlan['reKeyedLanes']>[number]['takesBefore'],
    owner: NonNullable<typeof takeLaneStore.value>['lanes'][number] | undefined
): boolean {
    const toById = new Map(to.map((take) => [take.id, take]));
    return from.every((source) => {
        const target = toById.get(source.id);
        if (target && timeOperationStateCodec.valuesEqual(projectReplayFacets(source), projectReplayFacets(target))) {
            return true;
        }
        const live = owner?.takes.find((take) => take.id === source.id);
        return !live || timeOperationStateCodec.valuesEqual(projectReplayFacets(live), projectReplayFacets(source));
    });
}

function transitionIsStillPrepared(
    transition: NonNullable<TakeLaneTransitionPlan['reKeyedLanes']>[number],
    lanes: NonNullable<typeof takeLaneStore.value>['lanes'],
    direction: 'apply' | 'restore'
): boolean {
    const owner = lanes.find((lane) => lane.id === transition.laneId || lane.trackId === transition.trackId);
    const from = direction === 'restore' ? transition.takesAfter : transition.takesBefore;
    const to = direction === 'restore' ? transition.takesBefore : transition.takesAfter;
    const reserved = new Map(to.map((take) => [take.id, take.clipId]));
    for (const take of from) {
        reserved.set(take.id, take.clipId);
    }
    const baseLane = owner ?? { id: transition.laneId, trackId: transition.trackId, takes: [], activeCompRegions: [] };
    return (
        reconcileTransitionBaseGaps(baseLane, transition, direction) !== null &&
        lanes.every((lane) => lane.id !== transition.laneId || lane.trackId === transition.trackId) &&
        reservedTakesOwnedByLane(lanes, owner, reserved) &&
        transitionTakesAreUnchanged(from, to, owner)
    );
}

function retiredLanesMatchLiveTrackIds(
    retiredLanes: TakeLaneTransitionPlan['retiredLanes'],
    lanes: NonNullable<typeof takeLaneStore.value>['lanes']
): boolean {
    return retiredLanes.every((snapshot) =>
        lanes.every((lane) => lane.id !== snapshot.lane.id || lane.trackId === snapshot.lane.trackId)
    );
}

export function takeLaneSourcesAndTakesAreStillPrepared(plan: TakeLaneTransitionPlan | null): boolean {
    if (!plan) {
        return true;
    }
    const lanes = takeLaneStore.value?.lanes ?? [];
    if (!retiredLanesMatchLiveTrackIds(plan.retiredLanes, lanes)) {
        return false;
    }
    const direction = plan.appliedEffect === 'restore' ? 'restore' : 'apply';
    return (plan.reKeyedLanes ?? []).every((transition) => transitionIsStillPrepared(transition, lanes, direction));
}
