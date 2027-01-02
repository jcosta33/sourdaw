import { type ClipSongGridOriginInput, shiftLoopOrigin } from '#/utils/clipLoopOrigin';
import { type AppAction } from '#/utils/handlerContract';

import { projectClipEditActionForGridOrigin } from './projectClipEditActionForGridOrigin';

function relocateClip(
    projected: ClipSongGridOriginInput,
    startBeat: number,
    endBeat = (projected.endBeat ?? startBeat) + (startBeat - projected.startBeat)
): ClipSongGridOriginInput {
    const delta = startBeat - projected.startBeat;
    return { ...projected, startBeat, endBeat, loopOriginBeat: shiftLoopOrigin(projected, delta) };
}

function projectNudgeClip(
    projected: ClipSongGridOriginInput,
    action: Extract<AppAction, { type: 'nudgeClip' }>
): ClipSongGridOriginInput {
    if (action.payload.placement) {
        return {
            ...projected,
            startBeat: action.payload.placement.startBeat,
            endBeat: action.payload.placement.endBeat,
            loopOriginBeat: action.payload.placement.loopOriginBeat,
        };
    }
    if (Number.isFinite(action.payload.beats)) {
        return relocateClip(projected, Math.max(0, projected.startBeat + action.payload.beats));
    }
    return projected;
}

function projectRestoreClipMoves(
    projected: ClipSongGridOriginInput,
    action: Extract<AppAction, { type: 'restoreClipMoves' }>,
    clipId: string
): ClipSongGridOriginInput {
    const moved = action.payload.movedClips.find((candidate) => candidate.clipId === clipId);
    if (moved) {
        return relocateClip(projected, moved.startBeat);
    }
    const shifted = action.payload.neighborShifts.find((candidate) => candidate.clipId === clipId);
    return shifted ? relocateClip(projected, shifted.origStartBeat, shifted.origEndBeat) : projected;
}

function projectMoveClipAction(
    projected: ClipSongGridOriginInput,
    action: AppAction,
    clipId: string
): ClipSongGridOriginInput {
    if (action.type === 'moveClip') {
        return action.payload.clipId === clipId ? relocateClip(projected, action.payload.startBeat) : projected;
    }
    if (action.type === 'moveClips') {
        const move = action.payload.moves.find((candidate) => candidate.clipId === clipId);
        return move ? relocateClip(projected, move.startBeat) : projected;
    }
    if (action.type === 'restoreClipPlacement') {
        if (action.payload.clipId !== clipId) {
            return projected;
        }
        return relocateClip(projected, action.payload.replacement.startBeat, action.payload.replacement.endBeat);
    }
    if (action.type === 'restoreClipMoves') {
        return projectRestoreClipMoves(projected, action, clipId);
    }
    if (action.type === 'nudgeClip') {
        return action.payload.clipId === clipId ? projectNudgeClip(projected, action) : projected;
    }
    return projected;
}

function projectClipLifecycleAction(
    projected: ClipSongGridOriginInput | null,
    action: AppAction,
    clipId: string
): ClipSongGridOriginInput | null {
    if (action.type === 'addClip') {
        if (action.payload.id !== clipId) {
            return projected;
        }
        return {
            startBeat: action.payload.startBeat,
            endBeat: action.payload.endBeat,
            midiOffsetBeats: action.payload.midiOffsetBeats,
            loopEnabled: action.payload.loopEnabled,
            loopLength: action.payload.loopLength,
        };
    }
    if (action.type === 'removeClip') {
        return action.payload.clipId === clipId ? null : projected;
    }
    if (action.type === 'restoreClip' && action.payload.clipId === clipId) {
        return { startBeat: action.payload.clipSnapshot.startBeat, endBeat: action.payload.clipSnapshot.endBeat };
    }
    return projected;
}

export function projectClipActionForGridOrigin(
    projected: ClipSongGridOriginInput | null,
    action: AppAction,
    clipId: string
): ClipSongGridOriginInput | null {
    if (action.type === 'addClip' || action.type === 'removeClip' || action.type === 'restoreClip') {
        return projectClipLifecycleAction(projected, action, clipId);
    }
    if (!projected) {
        return null;
    }
    const moved = projectMoveClipAction(projected, action, clipId);
    if (moved !== projected) {
        return moved;
    }
    return projectClipEditActionForGridOrigin(projected, action, clipId);
}
