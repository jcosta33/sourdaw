import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { type Clip } from '../../models/Track';
import { setClipDenoiseAudio } from '../../useCases/clipEditing/setClipDenoiseAudio';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { isSetClipDenoiseAudioSessionEntry } from './isSetClipDenoiseAudioSessionEntry';
import { admitWriteTargets, findWriteProtectionRefusal } from './writeProtection';

type SetClipDenoiseAudioAction = Extract<AppAction, { type: 'setClipDenoiseAudio' }>;
type DenoiseAudioPayload = SetClipDenoiseAudioAction['payload'];

type AudioTriple = {
    audioBufferId: string;
    originalAudioBufferId?: string;
    denoisedAudioBufferId?: string;
};

function findClip(clipId: string): Clip | undefined {
    for (const track of getTrackStoreState()?.tracks ?? []) {
        const clip = track.clips.find((candidate) => candidate.id === clipId);
        if (clip) {
            return clip;
        }
    }
    return undefined;
}

function hasExpectedGuard(payload: DenoiseAudioPayload): boolean {
    return (
        payload.expectedAudioBufferId !== undefined ||
        payload.expectedOriginalAudioBufferId !== undefined ||
        payload.expectedDenoisedAudioBufferId !== undefined
    );
}

function matchesExpected(clip: Clip, payload: DenoiseAudioPayload): boolean {
    if (!hasExpectedGuard(payload)) {
        return true;
    }
    return (
        clip.audioBufferId === payload.expectedAudioBufferId &&
        clip.originalAudioBufferId === payload.expectedOriginalAudioBufferId &&
        clip.denoisedAudioBufferId === payload.expectedDenoisedAudioBufferId
    );
}

function matchesTarget(clip: Clip, payload: DenoiseAudioPayload): boolean {
    return (
        clip.audioBufferId === payload.audioBufferId &&
        clip.originalAudioBufferId === payload.originalAudioBufferId &&
        clip.denoisedAudioBufferId === payload.denoisedAudioBufferId
    );
}

function findExpectedGuardRefusal(payload: DenoiseAudioPayload): string | null {
    if (
        payload.expectedAudioBufferId === '' ||
        payload.expectedOriginalAudioBufferId === '' ||
        payload.expectedDenoisedAudioBufferId === ''
    ) {
        return 'Expected denoise audio buffer IDs cannot be empty';
    }
    if (hasExpectedGuard(payload) && payload.expectedAudioBufferId === undefined) {
        return 'Expected audio buffer ID is required when expected denoise buffer IDs are provided';
    }
    return null;
}

function findRefusal(action: SetClipDenoiseAudioAction): string | null {
    const { payload } = action;
    const clip = findClip(payload.clipId);
    if (!clip) {
        return `Clip "${payload.clipId}" does not exist`;
    }
    if (clip.type !== 'audio') {
        return `Clip "${payload.clipId}" is not an audio clip`;
    }
    if (!payload.audioBufferId) {
        return 'Audio buffer ID is required';
    }
    if (payload.originalAudioBufferId === '' || payload.denoisedAudioBufferId === '') {
        return 'Optional denoise audio buffer IDs cannot be empty';
    }
    const guardRefusal = findExpectedGuardRefusal(payload);
    if (guardRefusal !== null) {
        return guardRefusal;
    }
    const protectionRefusal = findWriteProtectionRefusal({ clipIds: [payload.clipId] });
    if (protectionRefusal !== null) {
        return protectionRefusal;
    }
    if (!matchesExpected(clip, payload)) {
        return `Clip "${payload.clipId}" audio source has changed`;
    }
    return null;
}

function buildAudioTriple(
    audioBufferId: string,
    originalAudioBufferId: string | undefined,
    denoisedAudioBufferId: string | undefined
): AudioTriple {
    const triple: AudioTriple = { audioBufferId };
    if (originalAudioBufferId !== undefined) {
        triple.originalAudioBufferId = originalAudioBufferId;
    }
    if (denoisedAudioBufferId !== undefined) {
        triple.denoisedAudioBufferId = denoisedAudioBufferId;
    }
    return triple;
}

function buildReplayAction(clipId: string, target: AudioTriple, expected: AudioTriple): SetClipDenoiseAudioAction {
    const payload: DenoiseAudioPayload = {
        clipId,
        audioBufferId: target.audioBufferId,
        expectedAudioBufferId: expected.audioBufferId,
    };
    if (target.originalAudioBufferId !== undefined) {
        payload.originalAudioBufferId = target.originalAudioBufferId;
    }
    if (target.denoisedAudioBufferId !== undefined) {
        payload.denoisedAudioBufferId = target.denoisedAudioBufferId;
    }
    if (expected.originalAudioBufferId !== undefined) {
        payload.expectedOriginalAudioBufferId = expected.originalAudioBufferId;
    }
    if (expected.denoisedAudioBufferId !== undefined) {
        payload.expectedDenoisedAudioBufferId = expected.denoisedAudioBufferId;
    }
    return { type: 'setClipDenoiseAudio', payload };
}

function describeLabel(clip: Clip, payload: DenoiseAudioPayload): string {
    const samePair =
        payload.originalAudioBufferId !== undefined &&
        payload.denoisedAudioBufferId !== undefined &&
        clip.originalAudioBufferId === payload.originalAudioBufferId &&
        clip.denoisedAudioBufferId === payload.denoisedAudioBufferId;
    if (samePair && payload.audioBufferId === payload.originalAudioBufferId) {
        return 'Switch clip to original audio';
    }
    if (samePair && payload.audioBufferId === payload.denoisedAudioBufferId) {
        return 'Switch clip to denoised audio';
    }
    return 'Denoise clip';
}

export const handleSetClipDenoiseAudio = createHandler<'setClipDenoiseAudio'>({
    canReportConflict: true,
    batchExecution: 'singleton',
    admitForwardDispatch: admitWriteTargets((action) => ({ clipIds: [action.payload.clipId] })),
    canReapplyAfterDivergence: (action) =>
        typeof action.payload.expectedAudioBufferId === 'string' &&
        action.payload.expectedAudioBufferId.length > 0 &&
        findExpectedGuardRefusal(action.payload) === null,
    validate: (action) => findRefusal(action) === null,
    validationRefusalReason: findRefusal,
    compensationRefusalReason: findRefusal,
    validateSessionEntry: isSetClipDenoiseAudioSessionEntry,
    isNoop: (action) => {
        const clip = findClip(action.payload.clipId);
        if (!clip || clip.type !== 'audio') {
            return false;
        }
        return matchesExpected(clip, action.payload) && matchesTarget(clip, action.payload);
    },
    describe: (action) => {
        const clip = findClip(action.payload.clipId);
        if (!clip || clip.type !== 'audio' || !clip.audioBufferId) {
            return { label: 'Denoise clip', inverseAction: null };
        }
        const before = buildAudioTriple(clip.audioBufferId, clip.originalAudioBufferId, clip.denoisedAudioBufferId);
        const after = buildAudioTriple(
            action.payload.audioBufferId,
            action.payload.originalAudioBufferId,
            action.payload.denoisedAudioBufferId
        );
        return {
            label: describeLabel(clip, action.payload),
            inverseAction: buildReplayAction(clip.id, before, after),
            redoAction: buildReplayAction(clip.id, after, before),
        };
    },
    execute: (action) => {
        const { payload } = action;
        const clip = findClip(payload.clipId);
        if (!clip || clip.type !== 'audio') {
            return hasExpectedGuard(payload) ? { status: 'conflict' } : { status: 'no-write' };
        }
        if (!payload.audioBufferId) {
            return { status: 'no-write' };
        }
        if (!matchesExpected(clip, payload)) {
            return { status: 'conflict' };
        }
        if (matchesTarget(clip, payload)) {
            return { status: 'no-write' };
        }
        return toHandlerExecutionResult(
            setClipDenoiseAudio({
                clipId: payload.clipId,
                audioBufferId: payload.audioBufferId,
                originalAudioBufferId: payload.originalAudioBufferId,
                denoisedAudioBufferId: payload.denoisedAudioBufferId,
            })
        );
    },
    undoable: true,
});
