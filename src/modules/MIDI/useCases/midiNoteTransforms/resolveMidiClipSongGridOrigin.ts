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

function relocateClip(
    projected: ClipSongGridOriginInput,
    startBeat: number,
    endBeat = (projected.endBeat ?? startBeat) + (startBeat - projected.startBeat)
): ClipSongGridOriginInput {
    const delta = startBeat - projected.startBeat;
    return { ...projected, startBeat, endBeat, loopOriginBeat: shiftLoopOrigin(projected, delta) };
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
    return projected.loopEnabled === true && nextStartBeat >= projected.startBeat ? projected.startBeat : undefined;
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
    const rawOffsetBeats = (projected.midiOffsetBeats ?? 0) + (nextStartBeat - projected.startBeat);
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
    return { ...projected, midiOffsetBeats: action.payload.offset, loopOriginBeat: nextLoopOriginBeat };
}

function resolveSlipLoopOrigin(
    projected: ClipSongGridOriginInput,
    nextMidiOffsetBeats: number,
    oldOffset: number
): number | undefined {
    if (
        projected.loopEnabled === true &&
        projected.loopOriginBeat !== undefined &&
        Number.isFinite(projected.loopOriginBeat)
    ) {
        return projected.loopOriginBeat - (nextMidiOffsetBeats - oldOffset);
    }
    return projected.loopOriginBeat;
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
    return {
        ...projected,
        midiOffsetBeats: nextMidiOffsetBeats,
        loopOriginBeat: resolveSlipLoopOrigin(projected, nextMidiOffsetBeats, oldOffset),
    };
}

function projectSetClipLoop(
    projected: ClipSongGridOriginInput,
    action: Extract<AppAction, { type: 'setClipLoop' }>
): ClipSongGridOriginInput {
    const enabled = action.payload.enabled;
    const nextLoopOriginBeat = enabled === true ? projected.startBeat : projected.loopOriginBeat;
    let nextLoopLength = projected.loopLength;
    const hasUsableLoopLength = projected.loopLength !== undefined && projected.loopLength > 0;
    if (enabled === true && !hasUsableLoopLength && projected.endBeat !== undefined) {
        const clipDurationBeats = projected.endBeat - projected.startBeat;
        if (clipDurationBeats > 0) {
            nextLoopLength = clipDurationBeats;
        }
    }
    return { ...projected, loopEnabled: enabled, loopOriginBeat: nextLoopOriginBeat, loopLength: nextLoopLength };
}

function projectSetClipLoopLength(
    projected: ClipSongGridOriginInput,
    action: Extract<AppAction, { type: 'setClipLoopLength' }>
): ClipSongGridOriginInput {
    if (Number.isFinite(action.payload.loopLength) && action.payload.loopLength > 0) {
        return { ...projected, loopLength: action.payload.loopLength };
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

function projectClipEditAction(
    projected: ClipSongGridOriginInput,
    action: AppAction,
    clipId: string
): ClipSongGridOriginInput {
    if (action.type === 'trimClipStart') {
        return action.payload.clipId === clipId ? projectTrimClipStart(projected, action) : projected;
    }
    if (action.type === 'slipClipContent') {
        return action.payload.clipId === clipId ? projectSlipClipContent(projected, action) : projected;
    }
    if (action.type === 'setClipLoop') {
        return action.payload.clipId === clipId ? projectSetClipLoop(projected, action) : projected;
    }
    if (action.type === 'setClipLoopLength') {
        return action.payload.clipId === clipId ? projectSetClipLoopLength(projected, action) : projected;
    }
    return projected;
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
    const moved = projectMoveClipAction(projected, action, clipId);
    return moved !== projected ? moved : projectClipEditAction(projected, action, clipId);
}

export function resolveMidiClipSongGridOrigin(
    clipId: string,
    context?: HandlerValidationContext | HandlerNoopContext
): number {
    const liveClip = findLiveClip(clipId);
    let projected: ClipSongGridOriginInput | null = null;
    if (liveClip) {
        projected = {
            startBeat: liveClip.startBeat,
            endBeat: liveClip.endBeat,
            midiOffsetBeats: liveClip.midiOffsetBeats,
            loopEnabled: liveClip.loopEnabled,
            loopLength: liveClip.loopLength,
            loopOriginBeat: liveClip.loopOriginBeat,
        };
    }
    if (context?.actions !== undefined && context.actionIndex !== undefined) {
        for (const action of context.actions.slice(0, context.actionIndex)) {
            projected = projectClipAction(projected, action, clipId);
        }
    }
    return projected ? resolveClipSongGridOrigin(projected) : 0;
}
