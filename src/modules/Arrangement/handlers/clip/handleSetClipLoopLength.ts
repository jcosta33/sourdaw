import { createHandler } from '#/utils/createHandler';

import { setClipLoopLength } from '../../useCases/clipLoop/setClipLoopLength';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import {
    findClipForLoopLength,
    isSafeRequestedClipLoopLength,
    readClipLoopLengthState,
    transportIsBusy,
} from './clipLoopLengthState';
import { isSetClipLoopLengthSessionEntry } from './isClipLoopSessionEntry';

export const handleSetClipLoopLength = createHandler<'setClipLoopLength'>({
    canReportConflict: true,
    batchExecution: 'singleton',
    execute: (action) => {
        const clip = findClipForLoopLength(action.payload.clipId);
        if (
            transportIsBusy() ||
            !clip ||
            clip.locked ||
            !isSafeRequestedClipLoopLength(clip, action.payload.loopLength)
        ) {
            return { status: 'conflict' };
        }
        return toHandlerExecutionResult(setClipLoopLength(action.payload.clipId, action.payload.loopLength));
    },
    describe: (action) => {
        const clip = findClipForLoopLength(action.payload.clipId);
        const previous = clip ? readClipLoopLengthState(clip) : null;
        const next = { present: true, value: action.payload.loopLength };
        let label = `Set clip loop length to ${String(action.payload.loopLength)} beats`;
        if (clip && clip.loopEnabled !== true) {
            label = `${label}; clip looping is disabled, so the stored length is dormant until enabled`;
        }
        return {
            label,
            inverseAction: previous
                ? {
                      type: 'restoreClipLoopLength',
                      payload: { clipId: action.payload.clipId, expected: next, replacement: previous },
                  }
                : null,
            redoAction: previous
                ? {
                      type: 'restoreClipLoopLength',
                      payload: { clipId: action.payload.clipId, expected: previous, replacement: next },
                  }
                : action,
        };
    },
    isNoop: (action) => {
        if (transportIsBusy()) {
            return false;
        }
        const clip = findClipForLoopLength(action.payload.clipId);
        if (!clip || clip.locked || !isSafeRequestedClipLoopLength(clip, action.payload.loopLength)) {
            return false;
        }
        const current = readClipLoopLengthState(clip);
        return current.present && current.value === action.payload.loopLength;
    },
    validateSessionEntry: isSetClipLoopLengthSessionEntry,
    undoable: true,
});
