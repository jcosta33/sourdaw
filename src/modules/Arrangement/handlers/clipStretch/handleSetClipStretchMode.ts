import { createHandler } from '#/utils/createHandler';

import { type ClipStretchStateSnapshot } from '../../events/arrangementClipAppActions';
import { planStretchLoopFields, type StretchLoopFields } from '../../useCases/clipStretch/planStretchLoopFields';
import { readStretchLoopFields } from '../../useCases/clipStretch/readStretchLoopFields';
import { setClipStretchMode } from '../../useCases/clipStretch/setClipStretchMode';
import { stretchLoopFieldsMatch } from '../../useCases/clipStretch/stretchLoopFieldsMatch';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { isSetClipStretchModeSessionEntry } from './isClipStretchSessionEntry';

type StretchableClip = StretchLoopFields & {
    endBeat: number;
    startBeat: number;
    stretchMode?: 'off' | 'repitch' | 'timestretch';
    stretchRatio?: number;
};

function readStretchState(clip: StretchableClip): ClipStretchStateSnapshot {
    return {
        startBeat: clip.startBeat,
        endBeat: clip.endBeat,
        mode: { present: clip.stretchMode !== undefined, value: clip.stretchMode ?? 'off' },
        ratio: { present: clip.stretchRatio !== undefined, value: clip.stretchRatio ?? 1 },
    };
}

const capturedStretchStates = new WeakMap<object, ClipStretchStateSnapshot>();

function isValidStretchMode(value: unknown): value is 'off' | 'repitch' | 'timestretch' {
    return value === 'off' || value === 'repitch' || value === 'timestretch';
}

function statesMatch(left: ClipStretchStateSnapshot, right: ClipStretchStateSnapshot): boolean {
    return (
        Object.is(left.startBeat, right.startBeat) &&
        Object.is(left.endBeat, right.endBeat) &&
        left.mode.present === right.mode.present &&
        left.mode.value === right.mode.value &&
        left.ratio.present === right.ratio.present &&
        Object.is(left.ratio.value, right.ratio.value)
    );
}

function stretchStateMatches(clip: StretchableClip, state: ClipStretchStateSnapshot): boolean {
    return statesMatch(readStretchState(clip), state) && stretchLoopFieldsMatch(clip, state);
}

function findClip(clipId: string) {
    const state = getTrackStoreState();
    if (!state || !Array.isArray(state.tracks)) {
        return undefined;
    }
    for (const track of state.tracks) {
        if (!Array.isArray(track.clips)) {
            continue;
        }
        const clip = track.clips.find((candidate) => candidate.id === clipId);
        if (clip) {
            return clip;
        }
    }
    return undefined;
}

function findRefusal(action: { payload: { clipId: string; mode: 'off' | 'repitch' | 'timestretch' } }): string | null {
    if (!isValidStretchMode(action.payload.mode)) {
        return 'Invalid clip stretch mode';
    }
    const clip = findClip(action.payload.clipId);
    if (!clip) {
        return `Clip "${action.payload.clipId}" does not exist`;
    }
    const captured = capturedStretchStates.get(action);
    if (captured !== undefined && !stretchStateMatches(clip, captured)) {
        return `Clip "${action.payload.clipId}" stretch state has changed`;
    }
    return null;
}

export const handleSetClipStretchMode = createHandler<'setClipStretchMode'>({
    canReportConflict: true,
    validate: (action) => findRefusal(action) === null,
    validationRefusalReason: findRefusal,
    compensationRefusalReason: findRefusal,
    execute: (action, context) => {
        const captured = capturedStretchStates.get(action);
        if (captured !== undefined) {
            const clip = findClip(action.payload.clipId);
            if (!clip || !isValidStretchMode(action.payload.mode) || !stretchStateMatches(clip, captured)) {
                return { status: 'conflict' };
            }
        }
        const written = setClipStretchMode(action.payload.clipId, action.payload.mode);
        if (!written && context?.replaysRecordedHistory === true) {
            return { status: 'conflict' };
        }
        return toHandlerExecutionResult(written);
    },
    describe: (action, context) => {
        const clip = findClip(action.payload.clipId);
        if (!clip || !isValidStretchMode(action.payload.mode)) {
            capturedStretchStates.delete(action);
            return {
                label: `Set clip ${action.payload.clipId} stretch mode to ${action.payload.mode}`,
                inverseAction: null,
            };
        }
        const loopFields = planStretchLoopFields(clip, {
            stretchMode: action.payload.mode,
            stretchRatio: clip.stretchRatio,
        });
        const previousState = { ...readStretchState(clip), ...readStretchLoopFields(clip, loopFields) };
        if ((context?.actionIndex ?? 0) === 0) {
            capturedStretchStates.set(action, previousState);
        } else {
            capturedStretchStates.delete(action);
        }
        const nextState: ClipStretchStateSnapshot = {
            ...previousState,
            mode: { present: true, value: action.payload.mode },
            ...loopFields,
        };
        return {
            label: `Set clip "${clip.name}" (${clip.id}) stretch mode to ${action.payload.mode}`,
            inverseAction: {
                type: 'restoreClipStretchState',
                payload: { clipId: action.payload.clipId, expected: nextState, replacement: previousState },
            },
            redoAction: {
                type: 'restoreClipStretchState',
                payload: { clipId: action.payload.clipId, expected: previousState, replacement: nextState },
            },
        };
    },
    isNoop: (action) => {
        if (!isValidStretchMode(action.payload.mode)) {
            return false;
        }
        const clip = findClip(action.payload.clipId);
        return clip ? (clip.stretchMode ?? 'off') === action.payload.mode : false;
    },
    validateSessionEntry: isSetClipStretchModeSessionEntry,
    undoable: true,
});
