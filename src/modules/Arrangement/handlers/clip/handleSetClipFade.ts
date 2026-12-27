import {
    extractPartialFadeEndpoints,
    hasPartialFadeEndpoints,
    partialFadeEndpointsMatch,
    type PartialClipFadeEndpoints,
    stripPartialFadeEndpoints,
} from '#/utils/clipFadeEnvelope';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { setClipFade } from '../../useCases/clipEditing/setClipFade';
import { isMidiClip } from '../isMidiClip';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { admitsBatchClipEdit } from './admitsBatchClipEdit';
import { readPlannedClip } from './readPlannedClip';

type SetClipFadeAction = Extract<AppAction, { type: 'setClipFade' }>;
type FadeState = { fadeInBeats: number; fadeOutBeats: number; partialFade?: PartialClipFadeEndpoints };

function readFadeState(clipId: string, context?: HandlerValidationContext): FadeState | undefined {
    const clip = readPlannedClip(clipId, context);
    if (!clip) {
        return undefined;
    }
    const state: FadeState = { fadeInBeats: clip.fadeInBeats, fadeOutBeats: clip.fadeOutBeats };
    if (hasPartialFadeEndpoints(clip)) {
        state.partialFade = extractPartialFadeEndpoints(clip);
    }
    return state;
}

function hasGuard(action: SetClipFadeAction): boolean {
    return (
        action.payload.expectedFadeInBeats !== undefined ||
        action.payload.expectedFadeOutBeats !== undefined ||
        action.payload.expectedPartialFadeCapture !== undefined
    );
}

function satisfiesGuard(action: SetClipFadeAction, context?: HandlerValidationContext): boolean {
    if (!hasGuard(action)) {
        return true;
    }
    const current = readFadeState(action.payload.clipId, context);
    if (!current) {
        return false;
    }
    const { expectedFadeInBeats, expectedFadeOutBeats, expectedPartialFadeCapture } = action.payload;
    return (
        (expectedFadeInBeats === undefined || current.fadeInBeats === expectedFadeInBeats) &&
        (expectedFadeOutBeats === undefined || current.fadeOutBeats === expectedFadeOutBeats) &&
        (expectedPartialFadeCapture === undefined ||
            partialFadeEndpointsMatch(current.partialFade, expectedPartialFadeCapture))
    );
}

function computeNextPartial(
    action: SetClipFadeAction,
    previous: FadeState,
    nextFadeIn: number,
    nextFadeOut: number
): PartialClipFadeEndpoints | undefined {
    if (action.payload.partialFadeCapture !== undefined) {
        const extracted = extractPartialFadeEndpoints(action.payload.partialFadeCapture);
        return hasPartialFadeEndpoints(extracted) ? extracted : undefined;
    }
    if (!previous.partialFade) {
        return undefined;
    }
    const stripped = stripPartialFadeEndpoints(previous.partialFade, {
        fadeIn: nextFadeIn !== previous.fadeInBeats || nextFadeIn === 0,
        fadeOut: nextFadeOut !== previous.fadeOutBeats || nextFadeOut === 0,
    });
    return hasPartialFadeEndpoints(stripped) ? stripped : undefined;
}

function buildReplayPayload(
    clipId: string,
    target: FadeState,
    expected: FadeState,
    includePartial: boolean
): SetClipFadeAction {
    const payload: SetClipFadeAction['payload'] = {
        clipId,
        fadeInBeats: target.fadeInBeats,
        fadeOutBeats: target.fadeOutBeats,
        expectedFadeInBeats: expected.fadeInBeats,
        expectedFadeOutBeats: expected.fadeOutBeats,
    };
    if (includePartial) {
        payload.partialFadeCapture = target.partialFade ?? {};
        payload.expectedPartialFadeCapture = expected.partialFade ?? {};
    }
    return { type: 'setClipFade', payload };
}

export const handleSetClipFade = createHandler<'setClipFade'>({
    // Proven by the `canReportConflict` registry honesty spec; undo step-over (#2881) relies on it.
    canReportConflict: true,
    canReapplyAfterDivergence: hasGuard,
    validate: (action, context) =>
        admitsBatchClipEdit(action, hasGuard(action), context) && satisfiesGuard(action, context),
    execute: (action) => {
        // MIDI playback reads no fades, so a MIDI clip is refused rather than stored.
        if (isMidiClip(action.payload.clipId)) {
            return { status: 'no-write' };
        }
        if (!satisfiesGuard(action)) {
            return { status: 'conflict' };
        }
        const { clipId, fadeInBeats, fadeOutBeats, partialFadeCapture } = action.payload;
        if (partialFadeCapture !== undefined) {
            return toHandlerExecutionResult(setClipFade(clipId, fadeInBeats, fadeOutBeats, partialFadeCapture));
        }
        return toHandlerExecutionResult(setClipFade(clipId, fadeInBeats, fadeOutBeats));
    },
    describe: (action, context) => {
        const previous = readFadeState(action.payload.clipId, context);
        if (!previous) {
            return { label: 'Set clip fade', inverseAction: null };
        }
        const nextFadeIn = Math.max(0, action.payload.fadeInBeats);
        const nextFadeOut = Math.max(0, action.payload.fadeOutBeats);
        const nextPartial = computeNextPartial(action, previous, nextFadeIn, nextFadeOut);
        const next: FadeState = { fadeInBeats: nextFadeIn, fadeOutBeats: nextFadeOut, partialFade: nextPartial };
        const includePartial = previous.partialFade !== undefined || nextPartial !== undefined;
        return {
            label: 'Set clip fade',
            inverseAction: buildReplayPayload(action.payload.clipId, previous, next, includePartial),
            redoAction: buildReplayPayload(action.payload.clipId, next, previous, includePartial),
        };
    },
    isNoop: (action) => {
        const current = readFadeState(action.payload.clipId);
        if (!current) {
            return false;
        }
        const nextFadeIn = Math.max(0, action.payload.fadeInBeats);
        const nextFadeOut = Math.max(0, action.payload.fadeOutBeats);
        if (current.fadeInBeats !== nextFadeIn || current.fadeOutBeats !== nextFadeOut) {
            return false;
        }
        if (action.payload.partialFadeCapture === undefined) {
            return true;
        }
        return partialFadeEndpointsMatch(current.partialFade, action.payload.partialFadeCapture);
    },
    undoable: true,
});
