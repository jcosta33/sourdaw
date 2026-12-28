import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { type Clip } from '../../models/Track';
import { clampClipGain } from '../../transformers/clampClipGain';
import { getClipNormalizationTargetGain } from '../../useCases/clipEditing/getClipNormalizationTargetGain';
import { normalizeClip } from '../../useCases/clipEditing/normalizeClip';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { touchesClip } from './readPlannedClip';

type NormalizeClipAction = Extract<AppAction, { type: 'normalizeClip' }>;

type CapturedNormalization = { expectedGain: number; targetGain: number };

const capturedNormalizations = new WeakMap<object, CapturedNormalization>();

function findClipWithOwner(clipId: string) {
    for (const track of getTrackStoreState()?.tracks ?? []) {
        const clip = track.clips.find((candidate) => candidate.id === clipId);
        if (clip) {
            return { track, clip };
        }
    }
    return undefined;
}

function priorActionTouchesClip(clip: Clip, context?: HandlerValidationContext): boolean {
    if (!context || context.actionIndex <= 0) {
        return false;
    }
    return context.actions.slice(0, context.actionIndex).some((prior) => touchesClip(prior, clip));
}

function findNormalizeRefusal(action: NormalizeClipAction, context?: HandlerValidationContext): string | null {
    const { clipId, mode, targetDb } = action.payload;
    const owner = findClipWithOwner(clipId);
    if (!owner) {
        return `Clip "${clipId}" does not exist`;
    }
    const { track, clip } = owner;
    if (clip.type !== 'audio' || !clip.audioBufferId) {
        return `Clip "${clipId}" is not an audio clip with audio to normalize`;
    }
    if (priorActionTouchesClip(clip, context)) {
        return 'Normalize clip must not follow an earlier edit of its clip in the same batch';
    }
    if (track.frozen === true) {
        return `Track "${track.id}" is frozen`;
    }
    if (clip.locked === true) {
        return `Clip "${clipId}" is locked`;
    }
    const targetGain = getClipNormalizationTargetGain(clipId, mode, targetDb);
    if (targetGain === null) {
        return `Unable to compute normalization gain for clip "${clipId}"`;
    }
    const captured = capturedNormalizations.get(action);
    if (
        captured !== undefined &&
        (!Object.is(clip.gain, captured.expectedGain) || !Object.is(targetGain, captured.targetGain))
    ) {
        return `Clip "${clipId}" gain has changed`;
    }
    return null;
}

function normalizeClipLabel(payload: NormalizeClipAction['payload']): string {
    const mode = payload.mode ?? 'peak';
    if (mode === 'peak') {
        return `Normalize clip ${payload.clipId} using peak measurement`;
    }
    const targetDb = payload.targetDb ?? -14;
    if (mode === 'lufs') {
        return `Normalize clip ${payload.clipId} to ${targetDb} LUFS`;
    }
    return `Normalize clip ${payload.clipId} to ${targetDb} dB RMS`;
}

export const handleNormalizeClip = createHandler<'normalizeClip'>({
    canReportConflict: true,
    validate: (action, context) => findNormalizeRefusal(action, context) === null,
    validationRefusalReason: findNormalizeRefusal,
    compensationRefusalReason: findNormalizeRefusal,
    execute: (alpha, context) => {
        const captured = capturedNormalizations.get(alpha);
        if (captured !== undefined) {
            const clip = findClipWithOwner(alpha.payload.clipId)?.clip;
            const targetGain = getClipNormalizationTargetGain(
                alpha.payload.clipId,
                alpha.payload.mode,
                alpha.payload.targetDb
            );
            if (!clip || !Object.is(clip.gain, captured.expectedGain) || !Object.is(targetGain, captured.targetGain)) {
                return { status: 'conflict' };
            }
        }
        const didWrite = normalizeClip(alpha.payload.clipId, alpha.payload.mode, alpha.payload.targetDb);
        if (!didWrite) {
            if (
                (captured !== undefined && !Object.is(captured.expectedGain, captured.targetGain)) ||
                context?.replaysRecordedHistory === true
            ) {
                return { status: 'conflict' };
            }
            return { status: 'no-write' };
        }
        return toHandlerExecutionResult(didWrite);
    },
    describe: (alpha, context) => {
        const clip = findClipWithOwner(alpha.payload.clipId)?.clip;
        // Same computation `normalizeClip` uses to pick its write target gain — reusing it here,
        // before execute runs, lets the inverse carry the exact post-normalize gain as its replay
        // guard, so a stale replay refuses instead of silently overwriting a diverged gain.
        const targetGain = getClipNormalizationTargetGain(
            alpha.payload.clipId,
            alpha.payload.mode,
            alpha.payload.targetDb
        );
        const label = normalizeClipLabel(alpha.payload);

        if (clip && priorActionTouchesClip(clip, context)) {
            capturedNormalizations.delete(alpha);
            return { label, inverseAction: null };
        }
        if (clip && targetGain !== null) {
            capturedNormalizations.set(alpha, { expectedGain: clip.gain, targetGain });
        } else {
            capturedNormalizations.delete(alpha);
        }

        const description: {
            label: string;
            inverseAction: Extract<AppAction, { type: 'setClipGain' }> | null;
            redoAction?: Extract<AppAction, { type: 'setClipGain' }>;
        } = {
            label,
            inverseAction:
                clip && targetGain !== null
                    ? {
                          type: 'setClipGain',
                          payload: {
                              clipId: alpha.payload.clipId,
                              gain: clampClipGain(clip.gain),
                              expectedGain: targetGain,
                          },
                      }
                    : null,
        };
        if (clip && targetGain !== null) {
            description.redoAction = {
                type: 'setClipGain',
                payload: { clipId: alpha.payload.clipId, gain: targetGain, expectedGain: clampClipGain(clip.gain) },
            };
        }
        return description;
    },
    isNoop: (alpha) => {
        const targetGain = getClipNormalizationTargetGain(
            alpha.payload.clipId,
            alpha.payload.mode,
            alpha.payload.targetDb
        );
        const clip = findClipWithOwner(alpha.payload.clipId)?.clip;
        return targetGain !== null && clip !== undefined && Object.is(clip.gain, targetGain);
    },
    undoable: true,
});
