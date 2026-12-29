import { getHeldClips } from '../../models/TrackAlternativeClips';
import { collectLiveClipIds } from '../../services/collectLiveClipIds';
import { takeLaneStore } from '../../stores/takeLaneStore';

import { planTakeRetirement } from '../comping/planTakeRetirement';
import { restoreTakesForClip } from '../comping/restoreTakesForClip';

import { type PreparedHandle } from './preparedHandle';
import { type PreparedLocalState } from './preparedLocalState';
import { timeOperationStateCodec } from './timeOperationStateCodec';
import { type TakeLaneTransitionPlan } from './takeLaneTransitionPlan';

type PlannedTakeRetirement = NonNullable<ReturnType<typeof planTakeRetirement>>;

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
    // Captured identities must reach their own transition: removing them first
    // can leave the owning leg without a lane to retire or reconcile.
    const transitionTakeIds = new Set(
        (takeLanes?.reKeyedLanes ?? []).flatMap((lane) =>
            (takeLanes?.appliedEffect === 'restore' ? lane.takesAfter : lane.takesBefore).map((take) => take.id)
        )
    );
    const planOwnedLaneIds = new Set<string>();
    if (takeLanes?.appliedEffect === 'retire') {
        for (const snapshot of takeLanes.retiredLanes) {
            planOwnedLaneIds.add(snapshot.lane.id);
            for (const takeId of snapshot.retiredTakeIds ?? []) {
                transitionTakeIds.add(takeId);
            }
        }
    }
    // A retire plan owns its captured hosts; other live hosts may have existed
    // empty before deletion or replaced the captured lane through a peer edit.
    const preservedLaneIds = new Set(
        (capturedState?.lanes ?? []).filter((lane) => !planOwnedLaneIds.has(lane.id)).map((lane) => lane.id)
    );
    // The joined transition also owns its exact FROM source tiles. Retiring
    // them here makes that owner's later source guard refuse its own replay.
    const preservedBaseGapAudioSources = (takeLanes?.reKeyedLanes ?? []).flatMap(
        (lane) =>
            (takeLanes?.appliedEffect === 'restore' ? lane.baseGapAudioSourcesAfter : lane.baseGapAudioSourcesBefore) ??
            []
    );
    if (takeLanes?.appliedEffect === 'retire') {
        preservedBaseGapAudioSources.push(
            ...takeLanes.retiredLanes.flatMap((snapshot) => snapshot.retiredBaseGapAudioSources ?? [])
        );
    }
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
