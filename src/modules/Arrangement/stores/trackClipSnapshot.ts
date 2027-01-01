import { hasValidAudioSourceState } from '#/utils/audioSourceTime';
import { copyPartialFadeEndpoints } from '#/utils/clipFadeEnvelope';

import { type Clip, type ClipKneadBlob, type ClipKneadState } from '../models/Track';

import { applySkipMicroFadeFlags } from './applySkipMicroFadeFlags';
import {
    is_clip_type,
    is_finite_number,
    is_follow_action,
    is_not_null,
    is_plain_object,
    is_stretch_mode,
    type PlainObject,
} from './trackValueValidation';

function normalize_clip_overrides(value: unknown): Clip['overrides'] | null {
    if (!is_plain_object(value)) {
        return null;
    }

    const overrides: NonNullable<Clip['overrides']> = {};
    for (const [key, override_value] of Object.entries(value)) {
        if (typeof override_value === 'boolean') {
            overrides[key] = override_value;
        }
    }

    return overrides;
}

function normalize_clip_knead_blob(value: unknown): ClipKneadBlob | null {
    if (!is_plain_object(value)) {
        return null;
    }

    if (
        typeof value.id !== 'string' ||
        !is_finite_number(value.startTime) ||
        !is_finite_number(value.endTime) ||
        !is_finite_number(value.pitchCenterCents) ||
        !Array.isArray(value.pitchCurveCents) ||
        !value.pitchCurveCents.every(is_finite_number) ||
        !is_finite_number(value.voicedConfidence)
    ) {
        return null;
    }

    const blob: ClipKneadBlob = {
        id: value.id,
        startTime: value.startTime,
        endTime: value.endTime,
        pitchCenterCents: value.pitchCenterCents,
        pitchCurveCents: value.pitchCurveCents,
        voicedConfidence: value.voicedConfidence,
    };

    if (is_finite_number(value.originalPitchCenterCents)) {
        blob.originalPitchCenterCents = value.originalPitchCenterCents;
    }

    return blob;
}

function normalize_clip_knead_state(value: unknown): ClipKneadState | null {
    if (!is_plain_object(value)) {
        return null;
    }

    if (
        !Array.isArray(value.blobs) ||
        !is_finite_number(value.retuneSpeedMs) ||
        !is_finite_number(value.humanizePercent) ||
        typeof value.formantPreserve !== 'boolean'
    ) {
        return null;
    }

    return {
        blobs: value.blobs.map(normalize_clip_knead_blob).filter(is_not_null),
        retuneSpeedMs: value.retuneSpeedMs,
        humanizePercent: value.humanizePercent,
        formantPreserve: value.formantPreserve,
    };
}

function read_clip_identity(
    value: PlainObject
): Pick<Clip, 'id' | 'trackId' | 'name' | 'startBeat' | 'endBeat' | 'type'> | null {
    if (
        typeof value.id !== 'string' ||
        typeof value.trackId !== 'string' ||
        typeof value.name !== 'string' ||
        !is_finite_number(value.startBeat) ||
        !is_finite_number(value.endBeat) ||
        !is_clip_type(value.type)
    ) {
        return null;
    }
    return {
        id: value.id,
        trackId: value.trackId,
        name: value.name,
        startBeat: value.startBeat,
        endBeat: value.endBeat,
        type: value.type,
    };
}

function read_clip_defaults(
    value: PlainObject
): Pick<Clip, 'fadeInBeats' | 'fadeOutBeats' | 'gain' | 'color' | 'locked' | 'muted'> {
    return {
        fadeInBeats: is_finite_number(value.fadeInBeats) ? value.fadeInBeats : 0,
        fadeOutBeats: is_finite_number(value.fadeOutBeats) ? value.fadeOutBeats : 0,
        gain: is_finite_number(value.gain) ? value.gain : 1,
        color: typeof value.color === 'string' ? value.color : '',
        locked: typeof value.locked === 'boolean' ? value.locked : false,
        muted: typeof value.muted === 'boolean' ? value.muted : false,
    };
}

function apply_clip_source_fields(value: PlainObject, clip: Clip): void {
    for (const key of ['audioBufferId', 'originalAudioBufferId', 'denoisedAudioBufferId', 'fileId'] as const) {
        if (typeof value[key] === 'string') {
            clip[key] = value[key];
        }
    }
    if (typeof value.assetHash === 'string') {
        clip.assetHash = value.assetHash;
    }
    if (is_finite_number(value.audioOffsetBeats)) {
        clip.audioOffsetBeats = value.audioOffsetBeats;
    }
    if (is_finite_number(value.midiOffsetBeats)) {
        clip.midiOffsetBeats = value.midiOffsetBeats;
    }
}

function apply_clip_audio_source_fields(value: PlainObject, clip: Clip): void {
    if (clip.type !== 'audio' || !hasValidAudioSourceState(value) || !is_finite_number(value.audioOffsetSeconds)) {
        return;
    }
    clip.audioOffsetSeconds = value.audioOffsetSeconds;
    if (is_finite_number(value.audioUnwrappedOffsetSeconds)) {
        clip.audioUnwrappedOffsetSeconds = value.audioUnwrappedOffsetSeconds;
    }
    if (is_finite_number(value.audioLoopStartSeconds)) {
        clip.audioLoopStartSeconds = value.audioLoopStartSeconds;
    }
    if (is_finite_number(value.audioLoopPassEntrySeconds)) {
        clip.audioLoopPassEntrySeconds = value.audioLoopPassEntrySeconds;
    }
    if (is_finite_number(value.audioLoopPassOriginBeat)) {
        clip.audioLoopPassOriginBeat = value.audioLoopPassOriginBeat;
    }
}

function apply_clip_playback_fields(value: PlainObject, clip: Clip): void {
    if (is_stretch_mode(value.stretchMode)) {
        clip.stretchMode = value.stretchMode;
    }
    if (is_finite_number(value.stretchRatio)) {
        clip.stretchRatio = value.stretchRatio;
    }
    if (typeof value.loopEnabled === 'boolean') {
        clip.loopEnabled = value.loopEnabled;
    }
    if (is_finite_number(value.loopLength)) {
        clip.loopLength = value.loopLength;
    }
    if (is_finite_number(value.loopOriginBeat)) {
        clip.loopOriginBeat = value.loopOriginBeat;
    }
    if (is_follow_action(value.followAction)) {
        clip.followAction = value.followAction;
    }
}

function apply_clip_state_fields(value: PlainObject, clip: Clip): void {
    if (typeof value.generating === 'boolean') {
        clip.generating = value.generating;
    }
    if (typeof value.isGhost === 'boolean') {
        clip.isGhost = value.isGhost;
    }
    if (typeof value.isInlineEditing === 'boolean') {
        clip.isInlineEditing = value.isInlineEditing;
    }
    if (typeof value.parentClipId === 'string') {
        clip.parentClipId = value.parentClipId;
    }
    if (typeof value.isLinkedInstance === 'boolean') {
        clip.isLinkedInstance = value.isLinkedInstance;
    }
    if (is_finite_number(value.sourceKeyRoot)) {
        clip.sourceKeyRoot = value.sourceKeyRoot;
    }
    if (typeof value.sourceScaleName === 'string') {
        clip.sourceScaleName = value.sourceScaleName;
    }
}

function apply_clip_extension_fields(value: PlainObject, clip: Clip): void {
    const overrides = normalize_clip_overrides(value.overrides);
    if (overrides) {
        clip.overrides = overrides;
    }
    const knead_state = normalize_clip_knead_state(value.kneadState);
    if (knead_state) {
        clip.kneadState = knead_state;
    }
    applySkipMicroFadeFlags(value, clip);
    copyPartialFadeEndpoints(value, clip);
}

export function normalize_clip(value: unknown): Clip | null {
    if (!is_plain_object(value)) {
        return null;
    }
    const identity = read_clip_identity(value);
    if (!identity) {
        return null;
    }

    const clip: Clip = {
        ...identity,
        ...read_clip_defaults(value),
    };

    apply_clip_source_fields(value, clip);
    apply_clip_audio_source_fields(value, clip);
    apply_clip_playback_fields(value, clip);
    apply_clip_state_fields(value, clip);
    apply_clip_extension_fields(value, clip);

    return clip;
}

export function normalize_clip_array(value: unknown): Clip[] | null {
    if (!Array.isArray(value)) {
        return null;
    }

    return value.map(normalize_clip).filter(is_not_null);
}
