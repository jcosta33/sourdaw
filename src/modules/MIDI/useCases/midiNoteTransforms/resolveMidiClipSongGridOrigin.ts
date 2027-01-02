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

function projectTrimClipStart(
    projected: ClipSongGridOriginInput,
    action: Extract<AppAction, { type: 'trimClipStart' }>
): ClipSongGridOriginInput {
    if (projected.endBeat === undefined || !(action.payload.newStartBeat < projected.endBeat)) {
        return projected;
    }
    const nextStartBeat = Math.max(0, action.payload.newStartBeat);
    const delta = nextStartBeat - projected.startBeat;
    const explicitAnchor =
        action.payload.appliedLoopOriginBeat !== undefined
            ? action.payload.appliedLoopOriginBeat
            : action.payload.loopOriginBeat;
    let nextLoopOriginBeat: number | undefined;
    if (explicitAnchor === null) {
        nextLoopOriginBeat = undefined;
    } else if (explicitAnchor !== undefined && Number.isFinite(explicitAnchor)) {
        nextLoopOriginBeat = explicitAnchor;
    } else if (projected.loopOriginBeat !== undefined) {
        nextLoopOriginBeat = projected.loopOriginBeat;
    } else if (projected.loopEnabled === true && nextStartBeat >= projected.startBeat) {
        nextLoopOriginBeat = projected.startBeat;
    } else {
        nextLoopOriginBeat = undefined;
    }
    let nextMidiOffsetBeats: number | undefined;
    if (action.payload.midiOffsetBeats === null) {
        nextMidiOffsetBeats = undefined;
    } else if (action.payload.midiOffsetBeats !== undefined && Number.isFinite(action.payload.midiOffsetBeats)) {
        nextMidiOffsetBeats = action.payload.midiOffsetBeats;
    } else {
        const rawOffsetBeats = (projected.midiOffsetBeats ?? 0) + delta;
        nextMidiOffsetBeats = resolveLoopedOffsetBeats({
            offsetBeats: rawOffsetBeats,
            loopEnabled: projected.loopEnabled ?? false,
            clipDurationBeats: projected.endBeat - nextStartBeat,
            configuredLoopLengthBeats: projected.loopLength,
        });
    }
    return {
        ...projected,
        startBeat: nextStartBeat,
        midiOffsetBeats: nextMidiOffsetBeats,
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
    const oldOffset = projected.midiOffsetBeats ?? 0;
    const nextMidiOffsetBeats = resolveLoopedOffsetBeats({
        offsetBeats: action.payload.offset,
        loopEnabled: projected.loopEnabled ?? false,
        clipDurationBeats: projected.endBeat - projected.startBeat,
        configuredLoopLengthBeats: projected.loopLength,
    });
    const nextLoopOriginBeat =
        projected.loopEnabled === true &&
        projected.loopOriginBeat !== undefined &&
        Number.isFinite(projected.loopOriginBeat)
            ? projected.loopOriginBeat - (nextMidiOffsetBeats - oldOffset)
            : projected.loopOriginBeat;
    return {
        ...projected,
        midiOffsetBeats: nextMidiOffsetBeats,
        loopOriginBeat: nextLoopOriginBeat,
    };
}

function projectClipAction(
    projected: ClipSongGridOriginInput | null,
    action: AppAction,
    clipId: string
): ClipSongGridOriginInput | null {
    switch (action.type) {
        case 'addClip':
            return action.payload.id === clipId
                ? {
                      startBeat: action.payload.startBeat,
                      endBeat: action.payload.endBeat,
                      midiOffsetBeats: action.payload.midiOffsetBeats,
                      loopEnabled: action.payload.loopEnabled,
                      loopLength: action.payload.loopLength,
                  }
                : projected;
        case 'removeClip':
            return action.payload.clipId === clipId ? null : projected;
        case 'restoreClip':
            return action.payload.clipId === clipId
                ? {
                      startBeat: action.payload.clipSnapshot.startBeat,
                      endBeat: action.payload.clipSnapshot.endBeat,
                  }
                : projected;
        case 'moveClip':
            return action.payload.clipId === clipId && projected
                ? moveProjectedClip(projected, action.payload.startBeat)
                : projected;
        case 'moveClips': {
            if (!projected) {
                return null;
            }
            const move = action.payload.moves.find((candidate) => candidate.clipId === clipId);
            return move ? moveProjectedClip(projected, move.startBeat) : projected;
        }
        case 'restoreClipPlacement': {
            if (action.payload.clipId !== clipId || !projected) {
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
        case 'restoreClipMoves': {
            if (!projected) {
                return null;
            }
            const moved = action.payload.movedClips.find((candidate) => candidate.clipId === clipId);
            if (moved) {
                return moveProjectedClip(projected, moved.startBeat);
            }
            const shifted = action.payload.neighborShifts.find((candidate) => candidate.clipId === clipId);
            if (shifted) {
                const deltaBeats = shifted.origStartBeat - projected.startBeat;
                return {
                    ...projected,
                    startBeat: shifted.origStartBeat,
                    endBeat: shifted.origEndBeat,
                    loopOriginBeat: shiftLoopOrigin(projected, deltaBeats),
                };
            }
            return projected;
        }
        case 'trimClipStart':
            return action.payload.clipId === clipId && projected ? projectTrimClipStart(projected, action) : projected;
        case 'slipClipContent':
            return action.payload.clipId === clipId && projected ? projectSlipClipContent(projected, action) : projected;
        case 'setClipLoop': {
            if (action.payload.clipId !== clipId || !projected) {
                return projected;
            }
            const enabled = action.payload.enabled;
            const nextLoopOriginBeat = enabled === true ? projected.startBeat : projected.loopOriginBeat;
            const clipDurationBeats =
                projected.endBeat !== undefined ? projected.endBeat - projected.startBeat : undefined;
            const nextLoopLength =
                enabled === true &&
                (projected.loopLength === undefined || !(projected.loopLength > 0)) &&
                clipDurationBeats !== undefined &&
                clipDurationBeats > 0
                    ? clipDurationBeats
                    : projected.loopLength;
            return {
                ...projected,
                loopEnabled: enabled,
                loopOriginBeat: nextLoopOriginBeat,
                loopLength: nextLoopLength,
            };
        }
        case 'setClipLoopLength':
            return action.payload.clipId === clipId &&
                projected &&
                Number.isFinite(action.payload.loopLength) &&
                action.payload.loopLength > 0
                ? { ...projected, loopLength: action.payload.loopLength }
                : projected;
        default:
            return projected;
    }
}

export function resolveMidiClipSongGridOrigin(clipId: string): number {
    const clip = findLiveClip(clipId);
    return clip ? resolveClipSongGridOrigin(clip) : 0;
}

export function resolveMidiClipSongGridOriginForBatch(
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
