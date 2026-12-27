import { valuesEqual } from '#/utils/structuralEquality';

import { type TakeReKeyLaneTransitionSnapshot } from '../../events/arrangementClipAppActions';
import { type Take, type TakeLane } from '../../models/TakeLane';
import { replaceBaseGapAudioSources } from '../../stores/takeLaneWriteJournal';

import { reconcileTransitionBaseGaps } from './reconcileTakeReKeySources';
import { reconcileTransitionRegions } from './reconcileTransitionRegions';

function projectReKeyTakes(liveTakes: readonly Take[], from: readonly Take[], to: readonly Take[]): Take[] {
    const fromById = new Map(from.map((take) => [take.id, take]));
    const toIds = new Set(to.map((take) => take.id));
    const liveById = new Map(liveTakes.map((take) => [take.id, take]));
    let hasSelectedTake = liveTakes.some((take) => take.selected && (toIds.has(take.id) || !fromById.has(take.id)));
    const takes: Take[] = [];
    for (const target of to) {
        const source = fromById.get(target.id);
        const live = liveById.get(target.id);
        const modified = !source || !valuesEqual({ ...source, selected: false }, { ...target, selected: false });
        if (modified && live) {
            takes.push({ ...target, selected: live.selected });
        } else if (modified) {
            const selected = target.selected && !hasSelectedTake;
            hasSelectedTake = hasSelectedTake || selected;
            takes.push({ ...target, selected });
        } else if (live) {
            takes.push(live);
        }
    }
    takes.push(...liveTakes.filter((take) => !fromById.has(take.id) && !toIds.has(take.id)));
    return takes;
}

function applyReKeyTransition(
    lane: TakeLane,
    transition: TakeReKeyLaneTransitionSnapshot,
    direction: 'apply' | 'restore'
): void {
    const from = direction === 'apply' ? transition.takesBefore : transition.takesAfter;
    const to = direction === 'apply' ? transition.takesAfter : transition.takesBefore;
    const takes = projectReKeyTakes(lane.takes, from, to);
    const removedIds = new Set(
        lane.takes.filter((take) => !takes.some((next) => next.id === take.id)).map((take) => take.id)
    );
    const regionsFrom = direction === 'apply' ? transition.regionsBefore : transition.regionsAfter;
    const regionsTo = direction === 'apply' ? transition.regionsAfter : transition.regionsBefore;
    const regions = reconcileTransitionRegions(lane.activeCompRegions, regionsFrom, regionsTo, takes, removedIds);
    const gaps = reconcileTransitionBaseGaps(lane, transition, direction);
    lane.takes = takes;
    lane.activeCompRegions = [...regions];
    if (!gaps) {
        return;
    }
    const replacement = replaceBaseGapAudioSources(lane, gaps);
    if (replacement.baseGapAudioSources === undefined) {
        delete lane.baseGapAudioSources;
    } else {
        lane.baseGapAudioSources = replacement.baseGapAudioSources;
    }
}

export function projectReKeyOwners(
    lanes: TakeLane[],
    transitions: readonly TakeReKeyLaneTransitionSnapshot[],
    direction: 'apply' | 'restore'
): void {
    for (const transition of transitions) {
        const lane = lanes.find((live) => live.id === transition.laneId || live.trackId === transition.trackId);
        if (!lane) {
            continue;
        }
        applyReKeyTransition(lane, transition, direction);
    }
}
