import { unstoredLoopLengthEntry } from '#/utils/clipLoopOrigin';
import { createHandler } from '#/utils/createHandler';

import { type Clip } from '../../models/Track';
import { setClipLoop } from '../../useCases/clipLoop/setClipLoop';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { isSetClipLoopSessionEntry } from './isClipLoopSessionEntry';

/** A stored loop length the clip can play; an unusable stored value reads as no length. */
function usableLoopLength(value: number | undefined): number | null {
    return value !== undefined && Number.isFinite(value) && value > 0 ? value : null;
}

/** The loop length the clip stores once the toggle has run (#8996). */
function readLoopLengthAfterToggle(clip: Clip, enabled: boolean): number | null {
    if (!enabled) {
        return usableLoopLength(clip.loopLength);
    }
    const written = { ...clip, ...unstoredLoopLengthEntry(clip) };
    return usableLoopLength(written.loopLength);
}

function nextLoopAnchor(
    clip: { startBeat: number; loopOriginBeat?: number } | undefined,
    enabled: boolean
): number | null {
    if (!clip) {
        return null;
    }
    if (enabled) {
        return clip.startBeat;
    }
    return clip.loopOriginBeat ?? null;
}

/**
 * The loop states a toggle moves between.
 *
 * The pre-action state carries the clip's anchor so every inverse restores the
 * exact pre-action anchor state (#5198): `null` when the clip carried none, so
 * the undo removes the key a forward action minted instead of leaving it on a
 * never-looped clip. An anchorless entry would decode as legacy and replay the
 * mint — a disable's undo on a never-anchored clip would enable-and-mint
 * (#5198). The next state records its anchor: an enable records the restamped
 * startBeat, while a disable retains the existing anchor or null.
 *
 * Both carry the length only when the toggle changes it. Redo writes back the
 * length the enable leaves, which no restamp derives for a restore.
 */
function readToggleStates(clip: Clip, enabled: boolean) {
    const previousState = {
        present: clip.loopEnabled !== undefined,
        enabled: clip.loopEnabled ?? false,
        loopOriginBeat: clip.loopOriginBeat ?? null,
    };
    const nextState = { present: true, enabled, loopOriginBeat: nextLoopAnchor(clip, enabled) };
    const lengthBefore = usableLoopLength(clip.loopLength);
    const lengthAfter = readLoopLengthAfterToggle(clip, enabled);
    if (Object.is(lengthBefore, lengthAfter)) {
        return { previousState, nextState };
    }
    return {
        previousState: { ...previousState, loopLength: lengthBefore },
        nextState: { ...nextState, loopLength: lengthAfter },
    };
}

export const handleSetClipLoop = createHandler<'setClipLoop'>({
    execute: (action) => {
        return toHandlerExecutionResult(setClipLoop(action.payload.clipId, action.payload.enabled));
    },
    describe: (action) => {
        const clip = getTrackStoreState()
            ?.tracks.flatMap((track) => track.clips)
            .find((candidate) => candidate.id === action.payload.clipId);
        const states = clip ? readToggleStates(clip, action.payload.enabled) : null;
        return {
            label: action.payload.enabled ? 'Enable clip loop' : 'Disable clip loop',
            inverseAction: states
                ? {
                      type: 'restoreClipLoop',
                      payload: {
                          clipId: action.payload.clipId,
                          expected: states.nextState,
                          replacement: states.previousState,
                      },
                  }
                : null,
            redoAction: states
                ? {
                      type: 'restoreClipLoop',
                      payload: {
                          clipId: action.payload.clipId,
                          expected: states.previousState,
                          replacement: states.nextState,
                      },
                  }
                : action,
        };
    },
    isNoop: (action) => {
        const clip = getTrackStoreState()
            ?.tracks.flatMap((track) => track.clips)
            .find((candidate) => candidate.id === action.payload.clipId);
        return clip ? (clip.loopEnabled ?? false) === action.payload.enabled : false;
    },
    validateSessionEntry: isSetClipLoopSessionEntry,
    undoable: true,
});
