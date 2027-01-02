import { trackStore } from '#/modules/Arrangement/stores';
import {
    type ClipSongGridOriginInput,
    resolveClipSongGridOrigin,
    resolveLoopedOffsetBeats,
    shiftLoopOrigin,
} from '#/utils/clipLoopOrigin';
import { type AppAction, type HandlerNoopContext, type HandlerValidationContext } from '#/utils/handlerContract';

function findLiveClip(clipId: string) {
    for (const track of trackStore.value?.tracks ?? []) {
        const clip = track.clips.find((candidate) => candidate.id === clipId);
        if (clip) {
            return clip;
        }
    }
    return null;
}

function toGridOriginInput(clip: NonNullable<ReturnType<typeof findLiveClip>>): ClipSongGridOriginInput {
    return {
        startBeat: clip.startBeat,
        endBeat: clip.endBeat,
        midiOffsetBeats: clip.midiOffsetBeats,
        loopEnabled: clip.loopEnabled,
        loopLength: clip.loopLength,
        loopOriginBeat: clip.loopOriginBeat,
    };
}

function moveProjectedClip(projected: ClipSongGridOriginInput, nextStartBeat: number): ClipSongGridOriginInput {
    const deltaBeats = nextStartBeat - projected.startBeat;
    const endBeat = (projected.endBeat ?? nextStartBeat) + deltaBeats;
    return {
        ...projected,
        startBeat: nextStartBeat,
        endBeat,
        loopOriginBeat: shiftLoopOrigin(projected, deltaBeats),
    };
}

function resolveTrimLoopOrigin(
    projected: ClipSongGridOriginInput,
    action: Extract<AppAction, { type: 'trimClipStart' }>,
    nextStartBeat: number
): number | undefined {
    let explicitAnchor = action.payload.loopOriginBeat;
    if (action.payload.appliedLoopOriginBeat !== undefined) {
        explicitAnchor = action.payload.appliedLoopOriginBeat;
    }
    if (explicitAnchor === null) {
        return undefined;
    }
    if (explicitAnchor !== undefined && Number.isFinite(explicitAnchor)) {
        return explicitAnchor;
    }
    if (projected.loopOriginBeat !== undefined) {
        return projected.loopOriginBeat;
    }
    if (projected.loopEnabled === true && nextStartBeat >= projected.startBeat) {
        return projected.startBeat;
    }
    return undefined;
}

function resolveTrimMidiOffset(
    projected: ClipSongGridOriginInput,
    action: Extract<AppAction, { type: 'trimClipStart' }>,
    nextStartBeat: number
): number | undefined {
    if (action.payload.midiOffsetBeats === null) {
        return undefined;
    }
    if (action.payload.midiOffsetBeats !== undefined && Number.isFinite(action.payload.midiOffsetBeats)) {
        return action.payload.midiOffsetBeats;
    }
    const delta = nextStartBeat - projected.startBeat;
    const rawOffsetBeats = (projected.midiOffsetBeats ?? 0) + delta;
    return resolveLoopedOffsetBeats({
        offsetBeats: rawOffsetBeats,
        loopEnabled: projected.loopEnabled ?? false,
        clipDurationBeats: (projected.endBeat ?? nextStartBeat) - nextStartBeat,
        configuredLoopLengthBeats: projected.loopLength,
    });
}

function projectTrimClipStart(
    projected: ClipSongGridOriginInput,
    action: Extract<AppAction, { type: 'trimClipStart' }>
): ClipSongGridOriginInput {
    if (projected.endBeat === undefined || !(action.payload.newStartBeat < projected.endBeat)) {
        return projected;
    }
    const nextStartBeat = Math.max(0, action.payload.newStartBeat);
    return {
        ...projected,
        startBeat: nextStartBeat,
        midiOffsetBeats: resolveTrimMidiOffset(projected, action, nextStartBeat),
        loopOriginBeat: resolveTrimLoopOrigin(projected, action, nextStartBeat),
    };
}

function projectRecordedSlip(
    projected: ClipSongGridOriginInput,
    action: Extract<AppAction, { type: 'slipClipContent' }>
): ClipSongGridOriginInput {
    let nextLoopOriginBeat = projected.loopOriginBeat;
    if (action.payload.loopOriginBeat === null) {
        nextLoopOriginBeat = undefined;
    } else if (action.payload.loopOriginBeat !== undefined && Number.isFinite(action.payload.loopOriginBeat)) {
        nextLoopOriginBeat = action.payload.loopOriginBeat;
    }
    return {
        ...projected,
        midiOffsetBeats: action.payload.offset,
        loopOriginBeat: nextLoopOriginBeat,
    };
}

function projectSlipClipContent(
    projected: ClipSongGridOriginInput,
    action: Extract<AppAction, { type: 'slipClipContent' }>
): ClipSongGridOriginInput {
    if (
        action.payload.clipType !== 'midi' ||
        projected.endBeat === undefined ||
        !Number.isFinite(action.payload.offset)
    ) {
        return projected;
    }
    if (action.payload.rowLiftBeats !== undefined) {
        return projectRecordedSlip(projected, action);
    }
    const oldOffset = projected.midiOffsetBeats ?? 0;
    const nextMidiOffsetBeats = resolveLoopedOffsetBeats({
        offsetBeats: action.payload.offset,
        loopEnabled: projected.loopEnabled ?? false,
        clipDurationBeats: projected.endBeat - projected.startBeat,
        configuredLoopLengthBeats: projected.loopLength,
    });
    let nextLoopOriginBeat = projected.loopOriginBeat;
    if (
        projected.loopEnabled === true &&
        projected.loopOriginBeat !== undefined &&
        Number.isFinite(projected.loopOriginBeat)
    ) {
        nextLoopOriginBeat = projected.loopOriginBeat - (nextMidiOffsetBeats - oldOffset);
    }
    return {
        ...projected,
        midiOffsetBeats: nextMidiOffsetBeats,
        loopOriginBeat: nextLoopOriginBeat,
    };
}

function projectSetClipLoop(
    projected: ClipSongGridOriginInput,
    action: Extract<AppAction, { type: 'setClipLoop' }>
): ClipSongGridOriginInput {
    const enabled = action.payload.enabled;
    let nextLoopOriginBeat = projected.loopOriginBeat;
    if (enabled === true) {
        nextLoopOriginBeat = projected.startBeat;
    }
    let nextLoopLength = projected.loopLength;
    const hasUsableLoopLength = projected.loopLength !== undefined && projected.loopLength > 0;
    if (enabled === true && !hasUsableLoopLength && projected.endBeat !== undefined) {
        const clipDurationBeats = projected.endBeat - projected.startBeat;
        if (clipDurationBeats > 0) {
            nextLoopLength = clipDurationBeats;
        }
    }
    return {
        ...projected,
        loopEnabled: enabled,
        loopOriginBeat: nextLoopOriginBeat,
        loopLength: nextLoopLength,
    };
}

function projectRestoreClipMoves(
    projected: ClipSongGridOriginInput,
    action: Extract<AppAction, { type: 'restoreClipMoves' }>,
    clipId: string
): ClipSongGridOriginInput {
    const moved = action.payload.movedClips.find((candidate) => candidate.clipId === clipId);
    if (moved) {
        return moveProjectedClip(projected, moved.startBeat);
    }
    const shifted = action.payload.neighborShifts.find((candidate) => candidate.clipId === clipId);
    if (!shifted) {
        return projected;
    }
    const deltaBeats = shifted.origStartBeat - projected.startBeat;
    return {
        ...projected,
        startBeat: shifted.origStartBeat,
        endBeat: shifted.origEndBeat,
        loopOriginBeat: shiftLoopOrigin(projected, deltaBeats),
    };
}

function projectMoveClipAction(
    projected: ClipSongGridOriginInput,
    action: AppAction,
    clipId: string
): ClipSongGridOriginInput {
    if (action.type === 'moveClip') {
        if (action.payload.clipId !== clipId) {
            return projected;
        }
        return moveProjectedClip(projected, action.payload.startBeat);
    }
    if (action.type === 'moveClips') {
        const move = action.payload.moves.find((candidate) => candidate.clipId === clipId);
        return move ? moveProjectedClip(projected, move.startBeat) : projected;
    }
    if (action.type === 'restoreClipPlacement') {
        if (action.payload.clipId !== clipId) {
            return projected;
        }
        const deltaBeats = action.payload.replacement.startBeat - projected.startBeat;
        return {
            ...projected,
            startBeat: action.payload.replacement.startBeat,
            endBeat: action.payload.replacement.endBeat,
            loopOriginBeat: shiftLoopOrigin(projected, deltaBeats),
        };
    }
    if (action.type === 'restoreClipMoves') {
        return projectRestoreClipMoves(projected, action, clipId);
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
    if (action.type === 'restoreClip') {
        if (action.payload.clipId !== clipId) {
            return projected;
        }
        return {
            startBeat: action.payload.clipSnapshot.startBeat,
            endBeat: action.payload.clipSnapshot.endBeat,
        };
    }
    return projected;
}

function projectExistingClipAction(
    projected: ClipSongGridOriginInput,
    action: AppAction,
    clipId: string
): ClipSongGridOriginInput {
    switch (action.type) {
        case 'moveClip':
        case 'moveClips':
        case 'restoreClipPlacement':
        case 'restoreClipMoves':
            return projectMoveClipAction(projected, action, clipId);
        case 'trimClipStart':
            return action.payload.clipId === clipId ? projectTrimClipStart(projected, action) : projected;
        case 'slipClipContent':
            return action.payload.clipId === clipId ? projectSlipClipContent(projected, action) : projected;
        case 'setClipLoop':
            return action.payload.clipId === clipId ? projectSetClipLoop(projected, action) : projected;
        case 'setClipLoopLength':
            if (
                action.payload.clipId === clipId &&
                Number.isFinite(action.payload.loopLength) &&
                action.payload.loopLength > 0
            ) {
                return { ...projected, loopLength: action.payload.loopLength };
            }
            return projected;
        default:
            return projected;
    }
}

function projectClipAction(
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
    return projectExistingClipAction(projected, action, clipId);
}

export function resolveMidiClipSongGridOrigin(
    clipId: string,
    context?: HandlerValidationContext | HandlerNoopContext
): number {
    const liveClip = findLiveClip(clipId);
    let projected: ClipSongGridOriginInput | null = liveClip ? toGridOriginInput(liveClip) : null;
    if (context?.actions !== undefined && context.actionIndex !== undefined) {
        for (const action of context.actions.slice(0, context.actionIndex)) {
            projected = projectClipAction(projected, action, clipId);
        }
    }
    return projected ? resolveClipSongGridOrigin(projected) : 0;
}
