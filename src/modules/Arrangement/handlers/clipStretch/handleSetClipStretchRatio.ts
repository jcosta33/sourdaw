import { createHandler } from '#/utils/createHandler';

import { type ClipStretchStateSnapshot } from '../../events/arrangementClipAppActions';
import { clampRatio } from '../../useCases/clipStretch/helpers';
import { setClipStretchRatio } from '../../useCases/clipStretch/setClipStretchRatio';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { isSetClipStretchRatioSessionEntry } from './isClipStretchSessionEntry';

type StretchableClip = {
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

function findClip(clipId: string) {
    return getTrackStoreState()
        ?.tracks.flatMap((track) => track.clips)
        .find((candidate) => candidate.id === clipId);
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
    if (captured !== undefined && !statesMatch(readStretchState(clip), captured)) {
        return `Clip "${action.payload.clipId}" stretch state has changed`;
    }
    return null;
}

export const handleSetClipStretchRatio = createHandler<'setClipStretchRatio'>({
    canReportConflict: true,
    validate: (action) => findRefusal(action) === null,
    validationRefusalReason: findRefusal,
    compensationRefusalReason: findRefusal,
    execute: (action) => {
        const captured = capturedStretchStates.get(action);
        const state = getTrackStoreState();
        if (captured !== undefined) {
            const clip = state?.tracks
                .flatMap((track) => track.clips)
                .find((candidate) => candidate.id === action.payload.clipId);
            if (!clip || !isValidRatio(action.payload.ratio) || !statesMatch(readStretchState(clip), captured)) {
                return { status: 'conflict' };
            }
        } else if (state !== null) {
            const clip = state.tracks
                .flatMap((track) => track.clips)
                .find((candidate) => candidate.id === action.payload.clipId);
            if (!clip || !isValidRatio(action.payload.ratio)) {
                return { status: 'conflict' };
            }
        }
        return toHandlerExecutionResult(setClipStretchRatio(action.payload.clipId, action.payload.ratio));
    },
    describe: (action) => {
        const clip = findClip(action.payload.clipId);
        if (!clip || !isValidRatio(action.payload.ratio)) {
            capturedStretchStates.delete(action);
            return {
                label: `Set clip ${action.payload.clipId} stretch ratio to ${action.payload.ratio}`,
                inverseAction: null,
            };
        }
        const previousState = readStretchState(clip);
        capturedStretchStates.set(action, previousState);
        const nextState = getNextStretchState(clip, action.payload.ratio);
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
        return clip ? Object.is(clip.stretchRatio ?? 1, clampRatio(action.payload.ratio)) : false;
    },
    validateSessionEntry: isSetClipStretchRatioSessionEntry,
    undoable: true,
});
