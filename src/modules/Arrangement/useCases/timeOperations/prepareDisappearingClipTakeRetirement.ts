import { getHeldClips } from '../../models/TrackAlternativeClips';
import { collectLiveClipIds } from '../../services/collectLiveClipIds';
import { takeLaneStore } from '../../stores/takeLaneStore';
import { planTakeRetirement } from '../comping/planTakeRetirement';
import { restoreTakesForClip } from '../comping/restoreTakesForClip';

import { type PreparedHandle } from './preparedHandle';
import { type PreparedLocalState } from './preparedLocalState';
import { type TakeLaneTransitionPlan } from './takeLaneTransitionPlan';
import { timeOperationStateCodec } from './timeOperationStateCodec';

type PlannedTakeRetirement = NonNullable<ReturnType<typeof planTakeRetirement>>;
type ReKeyedLane = NonNullable<TakeLaneTransitionPlan['reKeyedLanes']>[number];
type BaseGapAudioSource = NonNullable<ReKeyedLane['baseGapAudioSourcesBefore']>[number];

function restoreRetiredTakes(retiredLanes: PlannedTakeRetirement['retiredLanes']): boolean {
    restoreTakesForClip(retiredLanes);
    for (const snapshot of retiredLanes) {
        const live = takeLaneStore.value?.lanes.find(
            (lane) => lane.id === snapshot.lane.id || lane.trackId === snapshot.lane.trackId
        );
        const retiredTakeIds = new Set(snapshot.retiredTakeIds);
        for (const take of snapshot.lane.takes.filter((take) => retiredTakeIds.has(take.id))) {
            if (
                !timeOperationStateCodec.valuesEqual(
                    live?.takes.find((entry) => entry.id === take.id),
                    take
                )
            ) {
                return false;
            }
        }
        for (const region of snapshot.lane.activeCompRegions.filter((region) => retiredTakeIds.has(region.takeId))) {
            if (!live?.activeCompRegions.some((entry) => timeOperationStateCodec.valuesEqual(entry, region))) {
                return false;
            }
        }
    }
    return true;
}

function collectTakeLaneOwnership(takeLanes: TakeLaneTransitionPlan | null): {
    transitionTakeIds: Set<string>;
    planOwnedLaneIds: Set<string>;
} {
    const transitionTakeIds = new Set<string>();
    const planOwnedLaneIds = new Set<string>();
    if (takeLanes === null) {
        return { transitionTakeIds, planOwnedLaneIds };
    }

    // Captured identities must reach their own transition: removing them first
    // can leave the owning leg without a lane to retire or reconcile.
    for (const lane of takeLanes.reKeyedLanes ?? []) {
        const takes = takeLanes.appliedEffect === 'restore' ? lane.takesAfter : lane.takesBefore;
        for (const take of takes) {
            transitionTakeIds.add(take.id);
        }
    }
    if (takeLanes.appliedEffect === 'retire') {
        for (const snapshot of takeLanes.retiredLanes) {
            planOwnedLaneIds.add(snapshot.lane.id);
            for (const takeId of snapshot.retiredTakeIds ?? []) {
                transitionTakeIds.add(takeId);
            }
        }
    }
    return { transitionTakeIds, planOwnedLaneIds };
}

function collectPreservedLaneIds(
    capturedState: typeof takeLaneStore.value,
    planOwnedLaneIds: ReadonlySet<string>
): Set<string> {
    // A retire plan owns its captured hosts; other live hosts may have existed
    // empty before deletion or replaced the captured lane through a peer edit.
    const lanes = capturedState?.lanes ?? [];
    return new Set(lanes.filter((lane) => !planOwnedLaneIds.has(lane.id)).map((lane) => lane.id));
}

function collectReKeyedBaseGapAudioSources(takeLanes: TakeLaneTransitionPlan): BaseGapAudioSource[] {
    const sources: BaseGapAudioSource[] = [];
    // The joined transition also owns its exact FROM source tiles. Retiring
    // them here makes that owner's later source guard refuse its own replay.
    for (const lane of takeLanes.reKeyedLanes ?? []) {
        const laneSources =
            takeLanes.appliedEffect === 'restore' ? lane.baseGapAudioSourcesAfter : lane.baseGapAudioSourcesBefore;
        for (const source of laneSources ?? []) {
            sources.push(source);
        }
    }
    return sources;
}

function collectRetiredBaseGapAudioSources(takeLanes: TakeLaneTransitionPlan): BaseGapAudioSource[] {
    if (takeLanes.appliedEffect !== 'retire') {
        return [];
    }
    const sources: BaseGapAudioSource[] = [];
    for (const snapshot of takeLanes.retiredLanes) {
        for (const source of snapshot.retiredBaseGapAudioSources ?? []) {
            sources.push(source);
        }
    }
    return sources;
}

function collectPreservedBaseGapAudioSources(takeLanes: TakeLaneTransitionPlan | null): BaseGapAudioSource[] {
    if (takeLanes === null) {
        return [];
    }
    return [...collectReKeyedBaseGapAudioSources(takeLanes), ...collectRetiredBaseGapAudioSources(takeLanes)];
}

export function prepareDisappearingClipTakeRetirement(
    local: PreparedLocalState,
    takeLanes: TakeLaneTransitionPlan | null
): PreparedHandle | null {
    const replacementClipIds = collectLiveClipIds(local.replacementTrackState.tracks);
    const disappearingClipIds = local.capturedTrackState.tracks.flatMap((track) =>
        getHeldClips(track)
            .filter((clip) => !replacementClipIds.has(clip.id))
            .map((clip) => clip.id)
    );
    const capturedState = takeLaneStore.value;
    const { transitionTakeIds, planOwnedLaneIds } = collectTakeLaneOwnership(takeLanes);
    const preservedLaneIds = collectPreservedLaneIds(capturedState, planOwnedLaneIds);
    const preservedBaseGapAudioSources = collectPreservedBaseGapAudioSources(takeLanes);
    const retirement = planTakeRetirement(disappearingClipIds, transitionTakeIds, {
        preservedLaneIds,
        preservedBaseGapAudioSources,
    });
    if (!retirement) {
        return null;
    }
    const nextState = { lanes: retirement.lanes };
    const retiredLanes = retirement.retiredLanes;
    let publicationAttempted = false;

    function restore(): boolean {
        if (!publicationAttempted) {
            return true;
        }
        return restoreRetiredTakes(retiredLanes);
    }

    return {
        name: 'Disappearing clip takes',
        hasChanges: true,
        apply: () => {
            if (takeLaneStore.value !== capturedState) {
                return false;
            }
            publicationAttempted = true;
            takeLaneStore.set(nextState);
            return takeLaneStore.value === nextState;
        },
        revert: restore,
        recoverAfterFailedApply: () => {
            try {
                return restore() ? [] : [new Error('Disappearing clip takes could not be restored')];
            } catch (error) {
                return [error];
            }
        },
    };
}
