import { type AppAction } from '#/utils/handlerContract';

import { type AgentRunScope } from '../models/AgentRun';
import { type ProjectContext } from '../models/ProjectContext';

import { coversArrangement } from './coversArrangement';
import { getPlannedActionTargetRanges } from './getPlannedActionTargetRanges';
import { placeClipAction } from './placeClipAction';
import { readPlaceInTime } from './readPlaceInTime';

type Ranges = AgentRunScope['targetRanges'];

type StatedRangeJudgement = {
    actions: readonly AppAction[];
    statedRanges: Ranges;
    /** Whether grounding held every `range` argument and every ruled beat argument of this batch to the request. */
    requestTied: boolean;
    context: Pick<ProjectContext, 'tracks'>;
};

/** `tied` needs no comparison, `timeless` has no place, and a list is every place the action writes. */
type Placement = 'tied' | 'timeless' | 'unreadable' | Ranges;

/**
 * Whether the application may put its own ranges in place of the ones the model stated. A refusal keeps
 * the model's ranges, which the chat's scope comparison then refuses.
 */
export function areStatedRangesAdmissible(judgement: StatedRangeJudgement): boolean {
    const { actions, statedRanges } = judgement;
    if (statedRanges.length === 0 || isSameRangeSet(statedRanges, getPlannedActionTargetRanges(actions))) {
        return true;
    }
    const placements = actions.map((action, actionIndex) => placeAction(judgement, action, actionIndex));
    if (placements.every((placement) => placement === 'timeless')) {
        return coversArrangement(statedRanges, judgement.context);
    }
    return placements.every((placement) => isWithin(placement, statedRanges));
}

function isWithin(placement: Placement, statedRanges: Ranges): boolean {
    if (placement === 'unreadable') {
        return false;
    }
    if (placement === 'tied' || placement === 'timeless') {
        return true;
    }
    return placement.every((place) =>
        statedRanges.some((range) => place.startBeat >= range.startBeat && place.endBeat <= range.endBeat)
    );
}

function describeRangeSet(ranges: Ranges): string {
    return JSON.stringify(
        ranges
            .map(({ startBeat, endBeat }) => [startBeat, endBeat] as const)
            .toSorted((first, second) => first[0] - second[0] || first[1] - second[1])
    );
}

function isSameRangeSet(left: Ranges, right: Ranges): boolean {
    return describeRangeSet(left) === describeRangeSet(right);
}

function placeAction(judgement: StatedRangeJudgement, action: AppAction, actionIndex: number): Placement {
    const placeInTime = readPlaceInTime(action);
    switch (placeInTime) {
        case 'request-range':
        case 'request-beats':
            return judgement.requestTied ? 'tied' : placeCompiledBeats(judgement.actions, actionIndex);
        case 'own-beats':
            return placeCompiledBeats(judgement.actions, actionIndex);
        case 'note-spans':
        case 'clip-span':
        case 'new-clip':
        case 'removed-clip':
        case 'trimmed-clip':
        case 'copied-clip':
        case 'moved-clip':
            return placeClipAction(judgement.actions, actionIndex, judgement.context.tracks);
        case 'whole-object':
            return 'timeless';
        case 'unread':
            return 'unreadable';
    }
}

function placeCompiledBeats(actions: readonly AppAction[], actionIndex: number): Placement {
    const ranges = getPlannedActionTargetRanges(actions, actionIndex);
    return ranges.length === 0 ? 'unreadable' : ranges;
}
