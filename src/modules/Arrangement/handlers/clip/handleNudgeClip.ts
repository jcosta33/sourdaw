import {
    clipAutomationMoveStateMatches,
    getClipAutomationMoveState,
    isExactClipAutomationMoveSnapshots,
} from '#/modules/Automation/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { type ClipAutomationLaneActionSnapshot } from '../../events/arrangementClipSnapshots';
import { type Clip } from '../../models/Track';
import { timelineEditingStore } from '../../stores/timelineEditingStore';
import { nudgeClip } from '../../useCases/clipEditing/nudgeClip';
import { planClipNudge } from '../../useCases/clipEditing/planClipNudge';
import { type ClipPlacement, readClipPlacement } from '../../useCases/clipEditing/readClipPlacement';
import { toGuardedHandlerExecutionResult } from '../toHandlerExecutionResult';

import { admitsBatchClipEdit } from './admitsBatchClipEdit';
import { isNudgeClipSessionEntry } from './clipValueSessionEntryValidators';
import { isSplitAction, projectsClip, readPlannedClip, touchesClip } from './readPlannedClip';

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

function applyPriorNudgeToAutomationLanes(
    prior: Extract<AppAction, { type: 'nudgeClip' }>,
    lanes: ClipAutomationLaneActionSnapshot[],
    stepContext: HandlerValidationContext
): ClipAutomationLaneActionSnapshot[] | null {
    const { clipId } = prior.payload;
    const priorClip = readPlannedClip(clipId, stepContext);
    if (!priorClip) {
        return null;
    }
    if (priorClip.locked) {
        return lanes;
    }
    if (!Number.isFinite(prior.payload.beats)) {
        return null;
    }
    if (prior.payload.automationLanes !== undefined) {
        if (
            prior.payload.placement === undefined ||
            !isExactClipAutomationMoveSnapshots(prior.payload.automationLanes)
        ) {
            return null;
        }
        return getClipAutomationMoveState({
            clipId,
            beatDelta: 0,
            lanes: prior.payload.automationLanes,
        }).previous;
    }
    const priorBefore = readClipPlacement(priorClip);
    const priorAfter = planClipNudge(priorClip, prior.payload.beats, prior.payload.placement);
    const priorDelta = priorAfter.startBeat - priorBefore.startBeat;
    if (priorDelta === 0) {
        return lanes;
    }
    return getClipAutomationMoveState({ clipId, beatDelta: priorDelta, lanes }).next;
}

function isRippleRemoveWithLanes(prior: AppAction, lanes: readonly ClipAutomationLaneActionSnapshot[]): boolean {
    return (
        prior.type === 'removeClip' &&
        (prior.payload.ripple ?? timelineEditingStore.value?.rippleEditing ?? false) &&
        lanes.length > 0
    );
}

function projectPriorActionAutomationLanes(
    prior: AppAction,
    liveClip: Clip,
    lanes: ClipAutomationLaneActionSnapshot[],
    stepContext: HandlerValidationContext
): ClipAutomationLaneActionSnapshot[] | null {
    if (prior.type === 'nudgeClip' && prior.payload.clipId === liveClip.id) {
        return applyPriorNudgeToAutomationLanes(prior, lanes, stepContext);
    }
    if (isRippleRemoveWithLanes(prior, lanes)) {
        return null;
    }
    if (!touchesClip(prior, liveClip)) {
        return lanes;
    }
    if (isSplitAction(prior)) {
        if (prior.type === 'splitClip' && lanes.length === 0) {
            return lanes;
        }
        return null;
    }
    if (!projectsClip(prior, liveClip)) {
        return null;
    }
    return lanes;
}

/**
 * Projects a clip's automation lanes through earlier actions in the batch.
 * Returns `null` when an earlier action may change the clip's lanes in a way
 * that cannot be projected exactly (deferring validation to live execution and
 * omitting lane snapshots from the recorded leg).
 */
function projectClipAutomationLanes(
    clipId: string,
    context: HandlerValidationContext | undefined
): ClipAutomationLaneActionSnapshot[] | null {
    let lanes: ClipAutomationLaneActionSnapshot[] | null = getClipAutomationMoveState({
        clipId,
        beatDelta: 0,
    }).previous;
    if (!context || context.actionIndex === 0) {
        return lanes;
    }
    const liveClip = readPlannedClip(clipId);
    if (!liveClip) {
        return null;
    }
    for (let index = 0; index < context.actionIndex; index += 1) {
        const prior = context.actions[index];
        if (!prior) {
            continue;
        }
        lanes = projectPriorActionAutomationLanes(prior, liveClip, lanes, { ...context, actionIndex: index });
        if (lanes === null) {
            return null;
        }
    }
    return lanes;
}

/**
 * The batch-aware form: validates against prefix-projected clip-scoped lanes when earlier actions
 * can be projected exactly, and otherwise defers to execution after predecessors run.
 */
function holdsExpectedAutomationInBatch(
    payload: NudgePayload,
    clip: Clip | undefined,
    context: HandlerValidationContext
): boolean {
    if (payload.expectedAutomationLanes === undefined || !clip) {
        return true;
    }
    const projected = projectClipAutomationLanes(payload.clipId, context);
    if (projected === null) {
        return true;
    }
    return clipAutomationMoveStateMatches(
        payload.clipId,
        payload.expectedAutomationLanes,
        projected.map((lane) => ({ ...lane, clipId: payload.clipId }))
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
            const lanesBefore = projectClipAutomationLanes(alpha.payload.clipId, context);
            if (lanesBefore !== null) {
                const delta = after.startBeat - before.startBeat;
                let lanesAfter: ClipAutomationLaneActionSnapshot[] | null;
                if (clip.locked) {
                    lanesAfter = lanesBefore;
                } else if (alpha.payload.automationLanes !== undefined) {
                    if (
                        alpha.payload.placement !== undefined &&
                        isExactClipAutomationMoveSnapshots(alpha.payload.automationLanes)
                    ) {
                        lanesAfter = getClipAutomationMoveState({
                            clipId: alpha.payload.clipId,
                            beatDelta: 0,
                            lanes: alpha.payload.automationLanes,
                        }).previous;
                    } else {
                        lanesAfter = null;
                    }
                } else if (delta === 0) {
                    lanesAfter = lanesBefore;
                } else {
                    lanesAfter = getClipAutomationMoveState({
                        clipId: alpha.payload.clipId,
                        beatDelta: delta,
                        lanes: lanesBefore,
                    }).next;
                }
                if (lanesAfter !== null) {
                    inverse.expectedAutomationLanes = lanesAfter;
                    inverse.automationLanes = lanesBefore;
                    redo.expectedAutomationLanes = lanesBefore;
                    redo.automationLanes = lanesAfter;
                }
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
    validateSessionEntry: isNudgeClipSessionEntry,
});
