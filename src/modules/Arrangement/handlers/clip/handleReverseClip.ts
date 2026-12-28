import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { captureClipPitchAnalysis } from '#/modules/Knead/useCases';
import { readTempoAtBeat } from '#/modules/Transport/stores';
import { hasPartialFadeEndpoints, type PartialClipFadeEndpoints } from '#/utils/clipFadeEnvelope';
import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { type Clip } from '../../models/Track';
import { captureClipAudioSource } from '../../useCases/clipEditing/clipAudioSourceFields';
import { findReversedBufferIdRefusal } from '../../useCases/clipEditing/findReversedBufferIdRefusal';
import { reverseClip } from '../../useCases/clipEditing/reverseClip';
import { reversedClipAudioOffsetBeats } from '../../useCases/clipEditing/reversedClipAudioOffsetBeats';
import { reversedClipAudioSource } from '../../useCases/clipEditing/reversedClipAudioSource';
import { reversedClipConsumedLengthBeats } from '../../useCases/clipEditing/reversedClipConsumedLengthBeats';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { liveTempoTimeline } from '../../useCases/liveTempoTimeline';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { isReverseClipSessionEntry } from './isReverseClipSessionEntry';
import { admitWriteTargets, findWriteProtectionRefusal } from './writeProtection';

type ReverseClipAction = Extract<AppAction, { type: 'reverseClip' }>;

type CapturedReverseState = {
    clip: Clip;
    reversed: ReturnType<typeof resolveReversedSource>;
    analysis: ReturnType<typeof captureClipPitchAnalysis>;
};

const capturedReverseStates = new WeakMap<object, CapturedReverseState>();

function reverseStateMatchesCaptured(clip: Clip, captured: CapturedReverseState): boolean {
    return (
        valuesEqual(clip, captured.clip) &&
        valuesEqual(resolveReversedSource(clip), captured.reversed) &&
        valuesEqual(captureClipPitchAnalysis(clip.id), captured.analysis)
    );
}

function findAudioClip(clipId: string) {
    for (const track of getTrackStoreState()?.tracks ?? []) {
        const clip = track.clips.find((candidate) => candidate.id === clipId);
        if (clip) {
            return clip;
        }
    }
    return undefined;
}

/** The forward run's source remap, read before it runs so redo replays it exactly. */
function resolveReversedSource(clip: Clip) {
    const buffer = clip.audioBufferId ? getCachedAudioBuffer({ bufferId: clip.audioBufferId }) : undefined;
    if (!buffer) {
        return { audioOffsetBeats: undefined, audioSource: clip.audioOffsetSeconds === undefined ? undefined : null };
    }
    const clipTempo = readTempoAtBeat({ beat: clip.startBeat });
    return {
        audioOffsetBeats: reversedClipAudioOffsetBeats({
            audioOffsetBeats: clip.audioOffsetBeats ?? 0,
            clipLengthBeats: reversedClipConsumedLengthBeats(clip, clipTempo, liveTempoTimeline.secondsAtBeat),
            bufferLength: buffer.length,
            sampleRate: buffer.sampleRate,
            tempo: clipTempo,
            stretchMode: clip.stretchMode,
            stretchRatio: clip.stretchRatio,
        }),
        audioSource: reversedClipAudioSource(
            clip,
            buffer.length / buffer.sampleRate,
            liveTempoTimeline.secondsAtBeat,
            clipTempo
        ),
    };
}

function captureBeatAlias(value: number | undefined): { present: false } | { present: true; value: number } {
    if (value === undefined) {
        return { present: false };
    }
    return { present: true, value };
}

/** The batch is a singleton, so the live stores are the state this action plans against. */
function findRefusal(action: ReverseClipAction): string | null {
    const { clipId } = action.payload;
    const owner = getTrackStoreState()?.tracks.find((track) =>
        track.clips.some((candidate) => candidate.id === clipId)
    );
    const clip = owner?.clips.find((candidate) => candidate.id === clipId);
    if (!owner || !clip) {
        return `Clip "${clipId}" does not exist`;
    }
    if (clip.type !== 'audio' || !clip.audioBufferId) {
        return `Clip "${clipId}" is not an audio clip with audio to reverse`;
    }
    const captured = capturedReverseStates.get(action);
    if (captured !== undefined && !reverseStateMatchesCaptured(clip, captured)) {
        return `Clip "${clipId}" state has changed`;
    }
    return findWriteProtectionRefusal({ clipIds: [clipId] }) ?? findAudioRefusal(clip, action.payload.reversedBufferId);
}

function findAudioRefusal(clip: Clip, reversedBufferId: string | undefined): string | null {
    if (!clip.audioBufferId || !getCachedAudioBuffer({ bufferId: clip.audioBufferId })) {
        return `The audio of clip "${clip.id}" is not loaded`;
    }
    const bufferRefusal = findReversedBufferIdRefusal(reversedBufferId, getTrackStoreState());
    if (bufferRefusal !== null) {
        return bufferRefusal;
    }
    if (resolveReversedSource(clip).audioSource === null) {
        return `Clip "${clip.id}" cannot be mirrored while it loops; bounce it to audio first`;
    }
    return null;
}

function buildReverseRestorePayloads(input: {
    clip: Clip;
    audioBufferId: string;
    reversedBufferId: string;
    reversed: ReturnType<typeof resolveReversedSource>;
    originalAudioSource: ReturnType<typeof captureClipAudioSource>;
    analysis: ReturnType<typeof captureClipPitchAnalysis>;
}) {
    const { clip, audioBufferId, reversedBufferId, reversed, originalAudioSource, analysis } = input;
    const inversePayload: Extract<AppAction, { type: 'restoreReversedClip' }>['payload'] = {
        clipId: clip.id,
        expectedAudioBufferId: reversedBufferId,
        audioBufferId,
        name: clip.name,
        fadeInBeats: clip.fadeInBeats,
        fadeOutBeats: clip.fadeOutBeats,
        audioOffsetBeatsCapture: captureBeatAlias(clip.audioOffsetBeats),
        ...analysis,
    };
    const redoPayload: Extract<AppAction, { type: 'restoreReversedClip' }>['payload'] = {
        clipId: clip.id,
        expectedAudioBufferId: audioBufferId,
        audioBufferId: reversedBufferId,
        name: `${clip.name} (reversed)`,
        fadeInBeats: clip.fadeOutBeats,
        fadeOutBeats: clip.fadeInBeats,
        audioOffsetBeatsCapture: captureBeatAlias(reversed.audioOffsetBeats),
    };
    if (clip.skipMicroFadeIn || clip.skipMicroFadeOut) {
        inversePayload.skipMicroFadeCapture = {
            in: clip.skipMicroFadeIn === true,
            out: clip.skipMicroFadeOut === true,
        };
        redoPayload.skipMicroFadeCapture = {
            in: clip.skipMicroFadeOut === true,
            out: clip.skipMicroFadeIn === true,
        };
    }
    if (hasPartialFadeEndpoints(clip)) {
        const inversePartial: PartialClipFadeEndpoints = {};
        const redoPartial: PartialClipFadeEndpoints = {};
        if (clip.fadeInStartGain !== undefined) {
            inversePartial.fadeInStartGain = clip.fadeInStartGain;
            redoPartial.fadeOutEndGain = clip.fadeInStartGain;
        }
        if (clip.fadeInEndGain !== undefined) {
            inversePartial.fadeInEndGain = clip.fadeInEndGain;
            redoPartial.fadeOutStartGain = clip.fadeInEndGain;
        }
        if (clip.fadeOutStartGain !== undefined) {
            inversePartial.fadeOutStartGain = clip.fadeOutStartGain;
            redoPartial.fadeInEndGain = clip.fadeOutStartGain;
        }
        if (clip.fadeOutEndGain !== undefined) {
            inversePartial.fadeOutEndGain = clip.fadeOutEndGain;
            redoPartial.fadeInStartGain = clip.fadeOutEndGain;
        }
        inversePayload.partialFadeCapture = inversePartial;
        redoPayload.partialFadeCapture = redoPartial;
    }
    if (clip.loopOriginBeat !== undefined) {
        inversePayload.loopOriginBeat = clip.loopOriginBeat;
        redoPayload.loopOriginBeat = clip.startBeat;
    }
    if (originalAudioSource) {
        inversePayload.audioSource = originalAudioSource;
    }
    if (reversed.audioSource) {
        redoPayload.audioSource = reversed.audioSource;
    }
    return { inversePayload, redoPayload };
}

export const handleReverseClip = createHandler<'reverseClip'>({
    canReportConflict: true,
    batchExecution: 'singleton',
    admitForwardDispatch: admitWriteTargets((action: ReverseClipAction) => ({ clipIds: [action.payload.clipId] })),
    validate: (action) => findRefusal(action) === null,
    validationRefusalReason: findRefusal,
    compensationRefusalReason: findRefusal,
    validateSessionEntry: isReverseClipSessionEntry,
    execute: (alpha, context) => {
        const bufferRefusal = findReversedBufferIdRefusal(alpha.payload.reversedBufferId, getTrackStoreState());
        if (bufferRefusal !== null) {
            return { status: 'conflict', reason: bufferRefusal };
        }
        const captured = capturedReverseStates.get(alpha);
        if (captured !== undefined) {
            const clip = findAudioClip(alpha.payload.clipId);
            if (!clip || !reverseStateMatchesCaptured(clip, captured)) {
                return { status: 'conflict' };
            }
        }
        const didWrite = reverseClip(alpha.payload.clipId, alpha.payload.reversedBufferId);
        if (!didWrite && (captured !== undefined || context?.replaysRecordedHistory === true)) {
            return { status: 'conflict' };
        }
        return toHandlerExecutionResult(didWrite);
    },
    describe: (alpha, context) => {
        const clip = findAudioClip(alpha.payload.clipId);
        const reversedBufferId = alpha.payload.reversedBufferId;
        if (!clip || clip.type !== 'audio' || !clip.audioBufferId || !reversedBufferId) {
            capturedReverseStates.delete(alpha);
            return { label: 'Reverse clip', inverseAction: null };
        }
        const reversed = resolveReversedSource(clip);
        if (reversed.audioSource === null) {
            capturedReverseStates.delete(alpha);
            return { label: 'Reverse clip', inverseAction: null };
        }
        const analysis = captureClipPitchAnalysis(alpha.payload.clipId);
        if ((context?.actionIndex ?? 0) === 0) {
            capturedReverseStates.set(alpha, structuredClone({ clip, reversed, analysis }));
        } else {
            capturedReverseStates.delete(alpha);
        }
        const { inversePayload, redoPayload } = buildReverseRestorePayloads({
            clip,
            audioBufferId: clip.audioBufferId,
            reversedBufferId,
            reversed,
            originalAudioSource: captureClipAudioSource(clip),
            analysis,
        });
        return {
            label: 'Reverse clip',
            inverseAction: { type: 'restoreReversedClip', payload: inversePayload },
            redoAction: { type: 'restoreReversedClip', payload: redoPayload },
        };
    },
    undoable: true,
});
