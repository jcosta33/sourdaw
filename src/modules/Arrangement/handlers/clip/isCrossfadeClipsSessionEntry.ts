import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { hasExactAudioSourceFields } from '#/utils/hasExactAudioSourceFields';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { DEFAULT_CROSSFADE_BEATS } from '../../useCases/clipEditing/crossfadeClips';

const PAYLOAD_KEYS = ['clipAId', 'clipBId', 'expected', 'replacement'] as const;
const SNAPSHOT_KEYS = [
    'clipAEndBeat',
    'clipAFadeOutBeats',
    'clipBStartBeat',
    'clipBFadeInBeats',
    'clipBAudioOffsetBeats',
    'clipBMidiOffsetBeats',
    'clipBLoopOriginBeat',
    'clipBAudioSource',
] as const;
const OPTIONAL_NUMBER_KEYS = ['clipBAudioOffsetBeats', 'clipBMidiOffsetBeats', 'clipBLoopOriginBeat'] as const;
const AUDIO_SOURCE_KEYS = [
    'audioOffsetSeconds',
    'audioUnwrappedOffsetSeconds',
    'audioLoopStartSeconds',
    'audioLoopPassEntrySeconds',
    'audioLoopPassOriginBeat',
] as const;

type CrossfadeSnapshot = {
    clipAEndBeat: number;
    clipAFadeOutBeats: number;
    clipBStartBeat: number;
    clipBFadeInBeats: number;
    clipBAudioOffsetBeats?: number;
    clipBMidiOffsetBeats?: number;
    clipBLoopOriginBeat?: number;
    clipBAudioSource?: Record<string, unknown>;
};

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    const ownKeys = Object.keys(value);
    return ownKeys.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isValidAudioSource(value: unknown): boolean {
    if (!isRecord(value)) {
        return false;
    }
    const keysAllowed = Object.keys(value).every((key) => (AUDIO_SOURCE_KEYS as readonly string[]).includes(key));
    return keysAllowed && hasExactAudioSourceFields(value);
}

function hasValidCrossfadeNumbers(value: Record<string, unknown>): boolean {
    const validRequired =
        isFiniteNumber(value.clipAEndBeat) &&
        value.clipAEndBeat > 0 &&
        isFiniteNumber(value.clipAFadeOutBeats) &&
        value.clipAFadeOutBeats >= 0 &&
        isFiniteNumber(value.clipBStartBeat) &&
        value.clipBStartBeat >= 0 &&
        isFiniteNumber(value.clipBFadeInBeats) &&
        value.clipBFadeInBeats >= 0;
    return validRequired && OPTIONAL_NUMBER_KEYS.every((key) => value[key] === undefined || isFiniteNumber(value[key]));
}

function isCrossfadeSnapshot(value: unknown): value is CrossfadeSnapshot {
    if (!isRecord(value)) {
        return false;
    }
    const keysAllowed = Object.keys(value).every((key) => (SNAPSHOT_KEYS as readonly string[]).includes(key));
    if (!keysAllowed || !hasValidCrossfadeNumbers(value)) {
        return false;
    }
    return value.clipBAudioSource === undefined || isValidAudioSource(value.clipBAudioSource);
}

export function isRestoreCrossfadeClipsPayload(payload: unknown): payload is {
    clipAId: string;
    clipBId: string;
    expected: CrossfadeSnapshot;
    replacement: CrossfadeSnapshot;
} {
    if (!isRecord(payload) || !hasExactKeys(payload, PAYLOAD_KEYS)) {
        return false;
    }
    if (
        !isNonEmptyString(payload.clipAId) ||
        !isNonEmptyString(payload.clipBId) ||
        payload.clipAId === payload.clipBId
    ) {
        return false;
    }
    if (!isCrossfadeSnapshot(payload.expected) || !isCrossfadeSnapshot(payload.replacement)) {
        return false;
    }
    return !valuesEqual(payload.expected, payload.replacement);
}

function optionalPresenceMatches(previous: CrossfadeSnapshot, next: CrossfadeSnapshot): boolean {
    const keys = [...OPTIONAL_NUMBER_KEYS, 'clipBAudioSource'] as const;
    return keys.every((key) => (previous[key] !== undefined) === (next[key] !== undefined));
}

function crossfadeTransitionMatches(
    previous: CrossfadeSnapshot,
    next: CrossfadeSnapshot,
    durationBeats: number
): boolean {
    const halfDuration = durationBeats / 2;
    const overlap = next.clipAEndBeat - next.clipBStartBeat;
    const geometryValid =
        next.clipAEndBeat === previous.clipAEndBeat + halfDuration &&
        next.clipBStartBeat <= previous.clipBStartBeat &&
        next.clipBStartBeat >= Math.max(0, previous.clipBStartBeat - halfDuration) &&
        overlap >= 0 &&
        next.clipAFadeOutBeats === overlap &&
        next.clipBFadeInBeats === overlap;
    if (!geometryValid || !optionalPresenceMatches(previous, next)) {
        return false;
    }
    if (next.clipBAudioSource !== undefined && !Object.hasOwn(next.clipBAudioSource, 'audioOffsetSeconds')) {
        return false;
    }
    if (previous.clipBMidiOffsetBeats !== undefined) {
        const expectedMidiOffset = Math.max(
            0,
            previous.clipBMidiOffsetBeats + (next.clipBStartBeat - previous.clipBStartBeat)
        );
        return next.clipBMidiOffsetBeats === expectedMidiOffset;
    }
    return true;
}

const ACTION_KEYS = ['clipAId', 'clipBId', 'durationBeats'] as const;

function isValidCrossfadeActionPayload(payload: unknown): payload is {
    clipAId: string;
    clipBId: string;
    durationBeats?: number;
} {
    if (!isRecord(payload)) {
        return false;
    }
    const keysAllowed = Object.keys(payload).every((key) => (ACTION_KEYS as readonly string[]).includes(key));
    if (!keysAllowed || !isNonEmptyString(payload.clipAId) || !isNonEmptyString(payload.clipBId)) {
        return false;
    }
    if (payload.clipAId === payload.clipBId) {
        return false;
    }
    return payload.durationBeats === undefined || (isFiniteNumber(payload.durationBeats) && payload.durationBeats >= 0);
}

function crossfadeRestorePairMatches(
    clipAId: string,
    clipBId: string,
    inverse: { clipAId: string; clipBId: string; expected: CrossfadeSnapshot; replacement: CrossfadeSnapshot },
    redo: { clipAId: string; clipBId: string; expected: CrossfadeSnapshot; replacement: CrossfadeSnapshot }
): boolean {
    return (
        inverse.clipAId === clipAId &&
        inverse.clipBId === clipBId &&
        redo.clipAId === clipAId &&
        redo.clipBId === clipBId &&
        valuesEqual(inverse.expected, redo.replacement) &&
        valuesEqual(inverse.replacement, redo.expected)
    );
}

export function isCrossfadeClipsSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.action.type !== 'crossfadeClips' ||
        entry.inverseAction?.type !== 'restoreCrossfadeClips' ||
        entry.redoAction?.type !== 'restoreCrossfadeClips' ||
        !isValidCrossfadeActionPayload(entry.action.payload)
    ) {
        return false;
    }
    const { clipAId, clipBId, durationBeats: rawDuration } = entry.action.payload;
    const inverse = entry.inverseAction.payload;
    const redo = entry.redoAction.payload;
    if (!isRestoreCrossfadeClipsPayload(inverse) || !isRestoreCrossfadeClipsPayload(redo)) {
        return false;
    }
    if (!crossfadeRestorePairMatches(clipAId, clipBId, inverse, redo)) {
        return false;
    }
    const durationBeats = rawDuration ?? DEFAULT_CROSSFADE_BEATS;
    return crossfadeTransitionMatches(inverse.replacement, inverse.expected, durationBeats);
}
