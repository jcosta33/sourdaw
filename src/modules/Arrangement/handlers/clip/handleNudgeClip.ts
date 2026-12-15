import {
    clipAutomationMoveStateMatches,
    getClipAutomationMoveState,
    isExactClipAutomationMoveSnapshots,
} from '#/modules/Automation/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { type Clip } from '../../models/Track';
import { nudgeClip } from '../../useCases/clipEditing/nudgeClip';
import { planClipNudge } from '../../useCases/clipEditing/planClipNudge';
import { type ClipPlacement, readClipPlacement } from '../../useCases/clipEditing/readClipPlacement';
import { toGuardedHandlerExecutionResult } from '../toHandlerExecutionResult';

import { admitsBatchClipEdit } from './admitsBatchClipEdit';
import { readPlannedClip, touchesClip } from './readPlannedClip';

type NudgePayload = Extract<AppAction, { type: 'nudgeClip' }>['payload'];

function hasExpectation(payload: NudgePayload): boolean {
    return payload.expectedPlacement !== undefined || payload.expectedStartBeat !== undefined;
}

/** Whether two placements hold the same beats; an absent anchor equals only an absent anchor. */
function isSamePlacement(a: ClipPlacement, b: ClipPlacement): boolean {
    return (
        a.startBeat === b.startBeat &&
        a.endBeat === b.endBeat &&
        a.loopOriginBeat === b.loopOriginBeat &&
        a.audioLoopPassOriginBeat === b.audioLoopPassOriginBeat
    );
}

/** Whether the clip is where a recorded leg expects it: the whole placement, else the start alone, else anywhere. */
function holdsExpectedPlacement(payload: NudgePayload, clip: Clip | undefined): boolean {
    if (payload.expectedPlacement !== undefined) {
        return clip !== undefined && isSamePlacement(readClipPlacement(clip), payload.expectedPlacement);
    }
    if (payload.expectedStartBeat !== undefined) {
        return clip?.startBeat === payload.expectedStartBeat;
    }
    return true;
}

/** Whether a placement is one a clip can hold: finite beats, a positive span, and a start at or after beat 0. */
function isHoldablePlacement(placement: ClipPlacement): boolean {
    const anchors = [placement.loopOriginBeat, placement.audioLoopPassOriginBeat];
    return (
        Number.isFinite(placement.startBeat) &&
        Number.isFinite(placement.endBeat) &&
        placement.startBeat >= 0 &&
        placement.endBeat > placement.startBeat &&
        anchors.every((anchor) => anchor === undefined || Number.isFinite(anchor))
    );
}

/** Whether the payload names clip-scoped lanes: a recorded leg expects the lanes the other wrote and writes its own. */
function carriesAutomationLanes(payload: NudgePayload): boolean {
    return payload.expectedAutomationLanes !== undefined || payload.automationLanes !== undefined;
}

/** Lanes are written verbatim, so they come only as an exact pair on a recorded leg that also names its placement. */
function isAcceptableAutomationLanes(payload: NudgePayload): boolean {
    if (!carriesAutomationLanes(payload)) {
        return true;
    }
    return (
        payload.placement !== undefined &&
        isExactClipAutomationMoveSnapshots(payload.expectedAutomationLanes) &&
        isExactClipAutomationMoveSnapshots(payload.automationLanes)
    );
}

/** A placement is written verbatim, so only a recorded replay (which also carries its expectation) may name one, and only a holdable one. */
function isAcceptablePlacement(payload: NudgePayload): boolean {
    if (payload.placement === undefined) {
        return isAcceptableAutomationLanes(payload);
    }
    return (
        payload.expectedPlacement !== undefined &&
        isHoldablePlacement(payload.placement) &&
        isAcceptableAutomationLanes(payload)
    );
}

/**
 * Whether a recorded leg that moves a locked clip cannot replay. The writer leaves a locked clip alone, so
 * without this the leg would report no write and the refusal would never reach the user. A fresh nudge of a
 * locked clip, and a recorded leg that moves nothing, keep their no-op.
 */
function movesLockedClip(payload: NudgePayload, clip: Clip | undefined): boolean {
    if (!hasExpectation(payload) || !clip?.locked) {
        return false;
    }
    if (payload.placement) {
        return !isSamePlacement(readClipPlacement(clip), payload.placement);
    }
    return payload.beats !== 0;
}

/** Whether the clip's own lanes are where a recorded leg expects them; a leg recorded without lanes expects none. */
function holdsExpectedAutomation(payload: NudgePayload): boolean {
    return (
        payload.expectedAutomationLanes === undefined ||
        clipAutomationMoveStateMatches(payload.clipId, payload.expectedAutomationLanes)
    );
}

/**
 * The batch-aware form: when an earlier action of the batch may change the clip, its lanes at this point are
 * not the live ones and no projection plans them, so only execution, which runs after its predecessors, can
 * check them.
 */
function holdsExpectedAutomationInBatch(
    payload: NudgePayload,
    clip: Clip | undefined,
    context: HandlerValidationContext
): boolean {
    if (!clip || context.actions.slice(0, context.actionIndex).some((action) => touchesClip(action, clip))) {
        return true;
    }
    return holdsExpectedAutomation(payload);
}

/** Whether a recorded leg may be described with exact lanes: no other action of the batch touches the clip. */
function isOnlyEditOfClip(clip: Clip, context: HandlerValidationContext | undefined): boolean {
    return (
        !context ||
        context.actions.every((action, index) => index === context.actionIndex || !touchesClip(action, clip))
    );
}

function canReplayRecordedLeg(payload: NudgePayload, context: HandlerValidationContext): boolean {
    const clip = readPlannedClip(payload.clipId, context);
    return (
        holdsExpectedPlacement(payload, clip) &&
        !movesLockedClip(payload, clip) &&
        holdsExpectedAutomationInBatch(payload, clip, context)
    );
}

export const handleNudgeClip = createHandler<'nudgeClip'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (alpha) => hasExpectation(alpha.payload),
    validate: (alpha, context) =>
        admitsBatchClipEdit(alpha, hasExpectation(alpha.payload), context) &&
        isAcceptablePlacement(alpha.payload) &&
        (!hasExpectation(alpha.payload) || canReplayRecordedLeg(alpha.payload, context)),
    execute: (alpha) => {
        if (!isAcceptablePlacement(alpha.payload)) {
            return { status: 'conflict' };
        }
        // An unguarded nudge never reads the live clip here; the writer owns its own malformed-state refusal.
        if (hasExpectation(alpha.payload)) {
            const clip = readPlannedClip(alpha.payload.clipId);
            if (
                !holdsExpectedPlacement(alpha.payload, clip) ||
                movesLockedClip(alpha.payload, clip) ||
                !holdsExpectedAutomation(alpha.payload)
            ) {
                return { status: 'conflict' };
            }
        }
        const guarded = hasExpectation(alpha.payload);
        if (alpha.payload.placement) {
            return toGuardedHandlerExecutionResult(
                nudgeClip(
                    alpha.payload.clipId,
                    alpha.payload.beats,
                    alpha.payload.placement,
                    alpha.payload.automationLanes
                ),
                { guarded }
            );
        }
        return toGuardedHandlerExecutionResult(nudgeClip(alpha.payload.clipId, alpha.payload.beats), { guarded });
    },
    describe: (alpha, context) => {
        const label = `Nudge clip ${alpha.payload.beats > 0 ? 'right' : 'left'}`;
        try {
            const clip = readPlannedClip(alpha.payload.clipId, context);
            if (!clip) {
                return { label, inverseAction: null };
            }
            // The forward nudge clamps at beat 0 and shifts MIDI notes/automation by
            // the applied delta, so the recorded legs carry the exact placement they
            // write: undo restores the prior beats bit-for-bit and each leg expects
            // exactly the start the other wrote, whatever the float rounding of a
            // relative delta. A locked clip is not moved, so both placements are equal.
            const before = readClipPlacement(clip);
            const after = planClipNudge(clip, alpha.payload.beats, alpha.payload.placement);
            const inverse: Extract<AppAction, { type: 'nudgeClip' }>['payload'] = {
                clipId: alpha.payload.clipId,
                beats: before.startBeat - after.startBeat,
                expectedPlacement: after,
                placement: before,
            };
            const redo: Extract<AppAction, { type: 'nudgeClip' }>['payload'] = {
                clipId: alpha.payload.clipId,
                beats: alpha.payload.beats,
                expectedPlacement: before,
                placement: after,
            };
            // Clip-scoped lanes ride the clip at timeline-absolute beats, so each leg also expects the exact
            // points the other wrote and writes the exact points the recording holds: a peer point refuses the
            // replay, and a point the forward nudge clamped at beat 0 comes back where it was.
            if (isOnlyEditOfClip(clip, context)) {
                const moved = getClipAutomationMoveState({
                    clipId: alpha.payload.clipId,
                    beatDelta: after.startBeat - before.startBeat,
                });
                const lanesAfter = clip.locked ? moved.previous : (alpha.payload.automationLanes ?? moved.next);
                inverse.expectedAutomationLanes = lanesAfter;
                inverse.automationLanes = moved.previous;
                redo.expectedAutomationLanes = moved.previous;
                redo.automationLanes = lanesAfter;
            }
            return {
                label,
                inverseAction: { type: 'nudgeClip', payload: inverse },
                redoAction: { type: 'nudgeClip', payload: redo },
            };
        } catch {
            return { label, inverseAction: null };
        }
    },
    undoable: true,
});
