import { createHandler } from '#/utils/createHandler';

import { type ClipStretchStateSnapshot } from '../../events/arrangementClipAppActions';
import { fitClipToBeats } from '../../useCases/clipStretch/fitClipToBeats';
import { clampRatio } from '../../useCases/clipStretch/helpers';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { isFitClipToBeatsSessionEntry } from './isClipStretchSessionEntry';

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

function getNextStretchState(clip: StretchableClip, targetBeats: number): ClipStretchStateSnapshot {
    const currentDuration = clip.endBeat - clip.startBeat;
    const previousRatio = clip.stretchRatio ?? 1;
    const ratio = clampRatio((currentDuration * previousRatio) / targetBeats);
    const mode = clip.stretchMode === 'off' ? 'repitch' : (clip.stretchMode ?? 'off');
    return {
        startBeat: clip.startBeat,
        endBeat: clip.startBeat + targetBeats,
        mode: { present: clip.stretchMode === 'off' || clip.stretchMode !== undefined, value: mode },
        ratio: { present: true, value: ratio },
    };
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

const capturedStretchStates = new WeakMap<object, ClipStretchStateSnapshot>();

function isValidTargetBeats(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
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

function findRefusal(action: { payload: { clipId: string; targetBeats: number } }): string | null {
    if (!isValidTargetBeats(action.payload.targetBeats)) {
        return 'The target length must be a finite, positive number of beats';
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

export const handleFitClipToBeats = createHandler<'fitClipToBeats'>({
    canReportConflict: true,
    validate: (action) => findRefusal(action) === null,
    validationRefusalReason: findRefusal,
    compensationRefusalReason: findRefusal,
    execute: (action, context) => {
        const captured = capturedStretchStates.get(action);
        if (captured !== undefined) {
            const clip = findClip(action.payload.clipId);
            if (
                !clip ||
                !isValidTargetBeats(action.payload.targetBeats) ||
                !statesMatch(readStretchState(clip), captured)
            ) {
                return { status: 'conflict' };
            }
        }
        const written = fitClipToBeats(action.payload.clipId, action.payload.targetBeats);
        if (!written && context?.replaysRecordedHistory === true) {
            return { status: 'conflict' };
        }
        return toHandlerExecutionResult(written);
    },
    describe: (action, context) => {
        const clip = findClip(action.payload.clipId);
        if (!clip || !isValidTargetBeats(action.payload.targetBeats)) {
            capturedStretchStates.delete(action);
            return {
                label: `Fit clip ${action.payload.clipId} to ${action.payload.targetBeats} beats`,
                inverseAction: null,
            };
        }
        const previousState = readStretchState(clip);
        if ((context?.actionIndex ?? 0) === 0) {
            capturedStretchStates.set(action, previousState);
        } else {
            capturedStretchStates.delete(action);
        }
        const nextState = getNextStretchState(clip, action.payload.targetBeats);
        return {
            label: `Fit clip "${clip.name}" (${clip.id}) to ${action.payload.targetBeats} beats`,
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
        if (!isValidTargetBeats(action.payload.targetBeats)) {
            return false;
        }
        const clip = findClip(action.payload.clipId);
        return clip
            ? statesMatch(readStretchState(clip), getNextStretchState(clip, action.payload.targetBeats))
            : false;
    },
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    validateSessionEntry: isFitClipToBeatsSessionEntry,
    undoable: true,
});
