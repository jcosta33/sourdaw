import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { moveClip } from '../../useCases/clip/moveClip';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { type RippleMovePlan } from '../../useCases/rippleMove/planRippleMove';
import { planRippleMove } from '../../useCases/rippleMove/planRippleMove';
import { rippleMoveClip } from '../../useCases/rippleMove/rippleMoveClip';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';
import { isMoveClipsSessionEntry } from '../validateCreationSessionEntries';

import { mirrorRestoreClipMovesPayload } from './mirrorRestoreClipMovesPayload';

type MoveClipsAction = Extract<AppAction, { type: 'moveClips' }>;
type RestoreClipMovesAction = Extract<AppAction, { type: 'restoreClipMoves' }>;
type ClipMoveTarget = MoveClipsAction['payload']['moves'][number];

/** Where a previewed clip sat before the gesture — the store truth the drag preview never wrote. */
type MoveOrigin = {
    clipId: string;
    trackId: string;
    startBeat: number;
    endBeat: number;
};

type MoveClipsState = {
    origins: Map<string, MoveOrigin>;
    recordedRipplePlans: RippleMovePlan[];
    collateralDeltas: Map<string, number>;
    restoredClips: ClipMoveTarget[];
};

type PendingMoveClipsDescription = {
    label: string;
    inverseAction: RestoreClipMovesAction | null;
    redoAction?: RestoreClipMovesAction;
};

const moveClipsStates = new WeakMap<object, MoveClipsState>();
const pendingDescriptions = new WeakMap<object, PendingMoveClipsDescription>();

function getMoveClipsState(action: MoveClipsAction): MoveClipsState {
    const existing = moveClipsStates.get(action);
    if (existing) {
        return existing;
    }
    const origins = new Map<string, MoveOrigin>();
    for (const candidate of getTrackStoreState()?.tracks ?? []) {
        for (const clip of candidate.clips) {
            origins.set(clip.id, {
                clipId: clip.id,
                trackId: candidate.id,
                startBeat: clip.startBeat,
                endBeat: clip.endBeat,
            });
        }
    }
    const state: MoveClipsState = {
        origins,
        recordedRipplePlans: [],
        collateralDeltas: new Map(),
        restoredClips: [],
    };
    moveClipsStates.set(action, state);
    return state;
}

function resolvePreGestureShift(
    origins: ReadonlyMap<string, MoveOrigin>,
    shifted: { clipId: string; origStartBeat: number; origEndBeat: number }
): { clipId: string; origStartBeat: number; origEndBeat: number } {
    const preGesture = origins.get(shifted.clipId);
    if (!preGesture) {
        return shifted;
    }
    return {
        clipId: shifted.clipId,
        origStartBeat: preGesture.startBeat,
        origEndBeat: preGesture.endBeat,
    };
}

/**
 * First-wins merge across every clip's plan: excludes clips already restored by
 * `movedClips` and resolves each remaining neighbor to its true pre-gesture
 * origin so an intermediate post-Leg-1 position never leaks into Undo.
 */
function mergedNeighborShifts(state: MoveClipsState) {
    const movedIds = new Set(state.restoredClips.map((restored) => restored.clipId));
    const shiftMap = new Map<string, { clipId: string; origStartBeat: number; origEndBeat: number }>();
    for (const plan of state.recordedRipplePlans) {
        const gapCloseIds = new Set(plan.gapClosedClips.map((shifted) => shifted.clipId));
        const destOpenIds = new Set(plan.destinationOpenedClips.map((shifted) => shifted.clipId));
        for (const shifted of [...plan.gapClosedClips, ...plan.destinationOpenedClips]) {
            if (movedIds.has(shifted.clipId)) {
                continue;
            }
            if (gapCloseIds.has(shifted.clipId) && destOpenIds.has(shifted.clipId)) {
                continue;
            }
            if (!shiftMap.has(shifted.clipId)) {
                shiftMap.set(shifted.clipId, resolvePreGestureShift(state.origins, shifted));
            }
        }
    }
    return [...shiftMap.values()];
}

function captureExpectedPlacements(
    movedClips: readonly ClipMoveTarget[],
    neighborShifts: readonly { readonly clipId: string }[]
) {
    const targetIds = new Set([
        ...movedClips.map((moved) => moved.clipId),
        ...neighborShifts.map((shifted) => shifted.clipId),
    ]);
    const placements: { clipId: string; trackId: string; startBeat: number; endBeat: number }[] = [];
    const seen = new Set<string>();
    for (const track of getTrackStoreState()?.tracks ?? []) {
        for (const clip of track.clips) {
            if (!targetIds.has(clip.id) || seen.has(clip.id)) {
                continue;
            }
            seen.add(clip.id);
            placements.push({
                clipId: clip.id,
                trackId: track.id,
                startBeat: clip.startBeat,
                endBeat: clip.endBeat,
            });
        }
    }
    return placements;
}

function finalizeDescription(action: MoveClipsAction, state: MoveClipsState): void {
    const pending = pendingDescriptions.get(action);
    if (!pending) {
        return;
    }
    if (state.restoredClips.length === 0) {
        pending.inverseAction = null;
        pending.redoAction = undefined;
        return;
    }
    const movedClips = state.restoredClips.map((restored) => ({ ...restored }));
    const neighborShifts = mergedNeighborShifts(state);
    const inversePayload = {
        movedClips,
        neighborShifts,
        expectedPlacements: captureExpectedPlacements(movedClips, neighborShifts),
    };
    pending.inverseAction = { type: 'restoreClipMoves', payload: inversePayload };
    const redoPayload = mirrorRestoreClipMovesPayload(inversePayload);
    pending.redoAction = redoPayload === null ? undefined : { type: 'restoreClipMoves', payload: redoPayload };
}

function recordCollateralDeltas(
    state: MoveClipsState,
    beforeStarts: ReadonlyMap<string, number>,
    target: ClipMoveTarget
): void {
    const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === target.trackId);
    for (const clip of track?.clips ?? []) {
        if (clip.id === target.clipId) {
            continue;
        }
        const beforeStart = beforeStarts.get(clip.id);
        if (beforeStart !== undefined && !Object.is(clip.startBeat, beforeStart)) {
            const delta = clip.startBeat - beforeStart;
            state.collateralDeltas.set(clip.id, (state.collateralDeltas.get(clip.id) ?? 0) + delta);
        }
    }
}

/**
 * Runs one same-track ripple move and records its plan and pre-gesture origin
 * when it lands. Returns whether the ripple leg handled the target: a missing
 * clip or an unavailable plan leaves the move to the plain path below, while a
 * REFUSED move is handled and records nothing — its plan describes shifts
 * around a move that never happened, so no neighbor may move and no inverse
 * entry may claim it.
 */
function runRippleMove(
    state: MoveClipsState,
    restored: ClipMoveTarget[],
    target: ClipMoveTarget,
    origin: MoveOrigin
): boolean {
    // The callback's `if (clip)` guard: read the clip from the live store
    // before planning. A clip the memoized origin remembers but the store no
    // longer holds (replay or redo after a later delete) must skip the ripple
    // entirely — shifting neighbors around a move that never landed would
    // corrupt the timeline.
    const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === target.trackId);
    const clip = track?.clips.find((candidate) => candidate.id === target.clipId);
    if (!track || !clip) {
        return false;
    }
    // A no-op is not a refusal: the clip already sits at its target (an
    // earlier plan of this gesture put it there), so record its pre-gesture
    // origin as landed without planning or running an unexecuted ripple.
    if (Object.is(clip.startBeat, target.startBeat)) {
        restored.push({ clipId: target.clipId, trackId: origin.trackId, startBeat: origin.startBeat });
        return true;
    }
    const duration = clip.endBeat - clip.startBeat;
    const plan = planRippleMove({
        trackId: target.trackId,
        clipId: target.clipId,
        oldStartBeat: clip.startBeat,
        newStartBeat: target.startBeat,
        clipDuration: duration,
    });
    if (!plan) {
        return false;
    }
    const beforeStarts = new Map(track.clips.map((candidate) => [candidate.id, candidate.startBeat]));
    if (
        rippleMoveClip({
            trackId: target.trackId,
            clipId: target.clipId,
            newStartBeat: target.startBeat,
            clipDuration: duration,
            plan,
        })
    ) {
        state.recordedRipplePlans.push(plan);
        recordCollateralDeltas(state, beforeStarts, target);
        restored.push({ clipId: target.clipId, trackId: origin.trackId, startBeat: origin.startBeat });
    }
    return true;
}

export const handleMoveClips = createHandler<'moveClips'>({
    execute: (action) => {
        const state = getMoveClipsState(action);
        state.recordedRipplePlans = [];
        state.collateralDeltas.clear();
        const restored: ClipMoveTarget[] = [];
        for (const target of action.payload.moves) {
            const origin = state.origins.get(target.clipId);
            // A clip with no pre-gesture placement, and a release in place,
            // commit nothing — the callback loop's skip rules verbatim.
            if (!origin) {
                continue;
            }
            if (origin.trackId === target.trackId && Object.is(origin.startBeat, target.startBeat)) {
                continue;
            }
            if (action.payload.ripple && origin.trackId === target.trackId) {
                if (runRippleMove(state, restored, target, origin)) {
                    continue;
                }
            }
            // Anchor automation on the pre-gesture beat plus any collateral shift
            // an earlier ripple leg applied (and shifted automation for).
            const automationAnchor = origin.startBeat + (state.collateralDeltas.get(target.clipId) ?? 0);
            if (moveClip(target.clipId, target.trackId, target.startBeat, automationAnchor)) {
                restored.push({ clipId: target.clipId, trackId: origin.trackId, startBeat: origin.startBeat });
            }
        }
        state.restoredClips = restored;
        finalizeDescription(action, state);
        if (restored.length === 0) {
            return toHandlerExecutionResult(false);
        }
        return toHandlerExecutionResult(true);
    },
    describe: (action) => {
        const state = getMoveClipsState(action);
        const effective = action.payload.moves.filter((target) => {
            const origin = state.origins.get(target.clipId);
            if (!origin) {
                return false;
            }
            return origin.trackId !== target.trackId || !Object.is(origin.startBeat, target.startBeat);
        });
        const rippleApplies =
            action.payload.ripple &&
            effective.some((target) => state.origins.get(target.clipId)?.trackId === target.trackId);
        let label: string;
        if (rippleApplies) {
            label = 'Move clip (ripple)';
        } else if (effective.length > 1) {
            label = `Move ${effective.length} clips`;
        } else {
            label = 'Move clip';
        }
        // The real inverse only exists once the sequential writes have run —
        // planning every move up front would shift neighbors differently than
        // the gesture callback did — so `execute` finalizes the placeholder.
        const pending: PendingMoveClipsDescription = {
            label,
            inverseAction: { type: 'restoreClipMoves', payload: { movedClips: [], neighborShifts: [] } },
        };
        pendingDescriptions.set(action, pending);
        return pending;
    },
    undoable: true,
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    validateSessionEntry: isMoveClipsSessionEntry,
});
