import { type TempoChange } from '../../stores/tempoMapStore';
import { evaluateFollowActions, type FollowActionResult } from '../evaluateFollowActions';

import { beatAtSecondsFromAnchor } from './beatAtSecondsFromAnchor';

type FollowActionTrack = Parameters<typeof evaluateFollowActions>[0][number];

type PendingSeamWindow = {
    seamAudioTime: number;
    destinationBeat: number;
    endBeat: number;
    anchorAudioTime: number;
    anchorPosition: number;
};

type EvaluateTickFollowActionsInput = {
    tracks: readonly FollowActionTrack[];
    changes: readonly TempoChange[];
    baseTempo: number;
    previousTickTime: number;
    now: number;
    previousPosition: number;
    nextPosition: number;
    priorPendingSeam: PendingSeamWindow | null;
    lateWrap: boolean;
    loopEnd: number;
};

/**
 * Evaluate follow actions across a scheduler tick, including the dying pass
 * and incoming pass separated by an already-scheduled loop seam.
 */
export function evaluateTickFollowActions(input: EvaluateTickFollowActionsInput): FollowActionResult {
    const {
        tracks,
        changes,
        baseTempo,
        previousTickTime,
        now,
        previousPosition,
        nextPosition,
        priorPendingSeam,
        lateWrap,
        loopEnd,
    } = input;

    if (priorPendingSeam === null) {
        return evaluateFollowActions(tracks, previousPosition, nextPosition);
    }

    const dyingPrev = Math.min(
        priorPendingSeam.endBeat,
        beatAtSecondsFromAnchor(
            changes,
            priorPendingSeam.anchorPosition,
            previousTickTime - priorPendingSeam.anchorAudioTime,
            baseTempo
        )
    );

    if (now < priorPendingSeam.seamAudioTime) {
        const dyingNow = Math.min(
            priorPendingSeam.endBeat,
            beatAtSecondsFromAnchor(
                changes,
                priorPendingSeam.anchorPosition,
                now - priorPendingSeam.anchorAudioTime,
                baseTempo
            )
        );
        return evaluateFollowActions(tracks, dyingPrev, dyingNow);
    }

    const dyingResult = evaluateFollowActions(tracks, dyingPrev, priorPendingSeam.endBeat);
    if (dyingResult.shouldStop || dyingResult.jumpToPosition !== null) {
        return dyingResult;
    }

    return evaluateFollowActions(tracks, priorPendingSeam.destinationBeat, lateWrap ? loopEnd : nextPosition);
}
