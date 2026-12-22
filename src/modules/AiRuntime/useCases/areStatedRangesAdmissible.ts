import { type AppAction } from '#/utils/handlerContract';

import { type AgentRunScope } from '../models/AgentRun';
import { type PlaceInTime, placeInTimeByActionType } from '../models/PlaceInTimeByActionType';
import { type ProjectContext } from '../models/ProjectContext';
import { isRuntimeActionType } from '../models/RuntimeAction';

import { findRangePhrases } from './agentReference/groundingStrategies/findRangePhrases';
import { getPlannedActionTargetRange, getPlannedActionTargetRanges } from './getPlannedActionTargetRanges';
import { readArrangementRange } from './readArrangementRange';

type Ranges = AgentRunScope['targetRanges'];
type Range = Ranges[number];
type ClipId = string;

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
    const placements = actions.map((_action, actionIndex) => placeAction(judgement, actionIndex));
    if (placements.every((placement) => placement === 'timeless')) {
        return coversArrangement(statedRanges, judgement.context);
    }
    return placements.every((placement) => isWithin(placement, statedRanges));
}

/**
 * The beats the request names that a batch of whole-object commands cannot honour: every range the request states
 * short of the whole song, and none as soon as one command has a place or is compared some other way.
 */
export function findRangesNoCommandCanHonour(
    actions: readonly AppAction[],
    prompt: string,
    context: ProjectContext
): Ranges {
    if (!actions.every((action) => readPlaceInTime(action) === 'whole-object')) {
        return [];
    }
    return findRangePhrases(prompt, context).flatMap((phrase) => {
        if ('refusal' in phrase || coversArrangement([phrase], context)) {
            return [];
        }
        return [{ startBeat: phrase.startBeat, endBeat: phrase.endBeat }];
    });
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

function coversArrangement(statedRanges: Ranges, context: Pick<ProjectContext, 'tracks'>): boolean {
    const arrangementEnd = readArrangementRange(context)?.endBeat ?? 0;
    return statedRanges.some((range) => range.startBeat <= 0 && range.endBeat >= arrangementEnd);
}

function readPlaceInTime(action: AppAction): PlaceInTime {
    return isRuntimeActionType(action.type) ? placeInTimeByActionType[action.type] : 'unread';
}

function placeAction(judgement: StatedRangeJudgement, actionIndex: number): Placement {
    const action = judgement.actions[actionIndex]!;
    const placeInTime = readPlaceInTime(action);
    switch (placeInTime) {
        case 'request-range':
        case 'request-beats':
            return judgement.requestTied ? 'tied' : placeCompiledBeats(judgement.actions, actionIndex);
        case 'own-beats':
            return placeCompiledBeats(judgement.actions, actionIndex);
        case 'note-starts':
            return placeNoteStarts(action);
        case 'clip-span':
            return placeClipSpan(judgement, actionIndex);
        case 'moved-clip':
            return placeMovedClips(judgement, actionIndex);
        case 'whole-object':
            return 'timeless';
        case 'unread':
            return 'unreadable';
    }
}

function placeCompiledBeats(actions: readonly AppAction[], actionIndex: number): Placement {
    const ranges = getPlannedActionTargetRange(actions, actionIndex);
    return ranges.length === 0 ? 'unreadable' : ranges;
}

/** Note beats are the ones the command states. */
function placeNoteStarts(action: AppAction): Placement {
    if (action.type !== 'addNotes') {
        return 'unreadable';
    }
    return action.payload.notes.map((note) => ({ startBeat: note.startBeat, endBeat: note.startBeat }));
}

function readClipId(action: AppAction): ClipId | null {
    if ('payload' in action && typeof action.payload === 'object' && 'clipId' in action.payload) {
        return typeof action.payload.clipId === 'string' ? action.payload.clipId : null;
    }
    return null;
}

/** Whether an action may leave the clip somewhere other than where the project holds it now. */
function mayRelocate(action: AppAction, clipId: ClipId): boolean {
    if (action.type === 'moveClips') {
        return action.payload.moves.some((move) => move.clipId === clipId);
    }
    const placeInTime = readPlaceInTime(action);
    return (
        readClipId(action) === clipId &&
        (placeInTime === 'moved-clip' || placeInTime === 'own-beats' || placeInTime === 'unread')
    );
}

/**
 * The span a clip holds before the batch. Null when the project does not hold the clip, or an earlier
 * action of the batch may have relocated it.
 */
function readClipSpan(judgement: StatedRangeJudgement, actionIndex: number, clipId: ClipId): Range | null {
    if (judgement.actions.slice(0, actionIndex).some((earlier) => mayRelocate(earlier, clipId))) {
        return null;
    }
    const clip = judgement.context.tracks.flatMap((track) => track.clips).find((candidate) => candidate.id === clipId);
    return clip === undefined ? null : { startBeat: clip.startBeat, endBeat: clip.endBeat };
}

function placeClipSpan(judgement: StatedRangeJudgement, actionIndex: number): Placement {
    const clipId = readClipId(judgement.actions[actionIndex]!);
    const span = clipId === null ? null : readClipSpan(judgement, actionIndex, clipId);
    return span === null ? 'unreadable' : [span];
}

function readMoves(action: AppAction): ReadonlyArray<{ clipId: ClipId; toStartBeat: (from: number) => number }> | null {
    if (action.type === 'nudgeClip') {
        const { clipId, beats } = action.payload;
        return [{ clipId, toStartBeat: (from) => Math.max(0, from + beats) }];
    }
    if (action.type === 'moveClip') {
        const { clipId, startBeat } = action.payload;
        return [{ clipId, toStartBeat: () => startBeat }];
    }
    // A ripple also shifts neighbouring clips, which the moves do not name.
    if (action.type === 'moveClips' && !action.payload.ripple) {
        return action.payload.moves.map(({ clipId, startBeat }) => ({ clipId, toStartBeat: () => startBeat }));
    }
    return null;
}

function placeMovedClips(judgement: StatedRangeJudgement, actionIndex: number): Placement {
    const moves = readMoves(judgement.actions[actionIndex]!);
    if (moves === null) {
        return 'unreadable';
    }
    const landings: Ranges = [];
    for (const { clipId, toStartBeat } of moves) {
        const span = readClipSpan(judgement, actionIndex, clipId);
        if (span === null) {
            return 'unreadable';
        }
        const startBeat = toStartBeat(span.startBeat);
        landings.push({ startBeat, endBeat: startBeat + span.endBeat - span.startBeat });
    }
    return landings;
}
