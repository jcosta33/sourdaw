import { createHandler } from '#/utils/createHandler';

import { type ClipStretchStateSnapshot } from '../../events/arrangementClipAppActions';
import { clampRatio } from '../../useCases/clipStretch/helpers';
import { planStretchLoopFields, type StretchLoopFields } from '../../useCases/clipStretch/planStretchLoopFields';
import { readStretchLoopFields } from '../../useCases/clipStretch/readStretchLoopFields';
import { setClipStretchRatio } from '../../useCases/clipStretch/setClipStretchRatio';
import { stretchLoopFieldsMatch } from '../../useCases/clipStretch/stretchLoopFieldsMatch';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { isSetClipStretchRatioSessionEntry } from './isClipStretchSessionEntry';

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

function getNextStretchState(clip: StretchableClip, ratio: number): ClipStretchStateSnapshot {
    const clampedRatio = clampRatio(ratio);
    let endBeat = clip.endBeat;
    if (clip.stretchMode === 'repitch') {
        const originalDuration = clip.endBeat - clip.startBeat;
        const previousRatio = clip.stretchRatio ?? 1;
        const baseDuration = originalDuration * previousRatio;
        endBeat = clip.startBeat + baseDuration / clampedRatio;
    }
    return {
        startBeat: clip.startBeat,
        endBeat,
        mode: { present: clip.stretchMode !== undefined, value: clip.stretchMode ?? 'off' },
        ratio: { present: true, value: clampedRatio },
    };
}

const capturedStretchStates = new WeakMap<object, ClipStretchStateSnapshot>();

function isValidRatio(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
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

function findRefusal(action: { payload: { clipId: string; ratio: number } }): string | null {
    if (!isValidRatio(action.payload.ratio)) {
        return 'The stretch ratio must be a finite number';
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

export const handleSetClipStretchRatio = createHandler<'setClipStretchRatio'>({
    canReportConflict: true,
    validate: (action) => findRefusal(action) === null,
    validationRefusalReason: findRefusal,
    compensationRefusalReason: findRefusal,
    execute: (action, context) => {
        const captured = capturedStretchStates.get(action);
        if (captured !== undefined) {
            const clip = findClip(action.payload.clipId);
            if (!clip || !isValidRatio(action.payload.ratio) || !stretchStateMatches(clip, captured)) {
                return { status: 'conflict' };
            }
        }
        const written = setClipStretchRatio(action.payload.clipId, action.payload.ratio);
        if (!written && context?.replaysRecordedHistory === true) {
            return { status: 'conflict' };
        }
        return toHandlerExecutionResult(written);
    },
    describe: (action, context) => {
        const clip = findClip(action.payload.clipId);
        if (!clip || !isValidRatio(action.payload.ratio)) {
            capturedStretchStates.delete(action);
            return {
                label: `Set clip ${action.payload.clipId} stretch ratio to ${action.payload.ratio}`,
                inverseAction: null,
            };
        }
        const next = getNextStretchState(clip, action.payload.ratio);
        const loopFields = planStretchLoopFields(clip, {
            stretchMode: clip.stretchMode,
            stretchRatio: next.ratio.value,
        });
        const previousState = { ...readStretchState(clip), ...readStretchLoopFields(clip, loopFields) };
        if ((context?.actionIndex ?? 0) === 0) {
            capturedStretchStates.set(action, previousState);
        } else {
            capturedStretchStates.delete(action);
        }
        const nextState = { ...next, ...loopFields };
        return {
            label: `Set clip "${clip.name}" (${clip.id}) stretch ratio to ${action.payload.ratio}`,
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
        if (!isValidRatio(action.payload.ratio)) {
            return false;
        }
        const clip = findClip(action.payload.clipId);
        if (!clip || !Object.is(clip.stretchRatio ?? 1, clampRatio(action.payload.ratio))) {
            return false;
        }
        const next = getNextStretchState(clip, action.payload.ratio);
        const loopFields = planStretchLoopFields(clip, {
            stretchMode: clip.stretchMode,
            stretchRatio: next.ratio.value,
        });
        return stretchLoopFieldsMatch(clip, loopFields);
    },
    validateSessionEntry: isSetClipStretchRatioSessionEntry,
    undoable: true,
});
