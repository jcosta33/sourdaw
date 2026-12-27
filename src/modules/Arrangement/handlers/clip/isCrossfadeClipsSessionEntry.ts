import { isNormalizedFadeGain } from '#/utils/clipFadeEnvelope';
import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { hasExactAudioSourceFields } from '#/utils/hasExactAudioSourceFields';
import { boundStretchRatio } from '#/utils/stretchRatioBound';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { DEFAULT_CROSSFADE_BEATS } from '../../useCases/clipEditing/crossfadeClips';
import { isSameClipAudioSource } from '../../useCases/clipEditing/isSameClipAudioSource';

const MIN_STRETCH_FACTOR = boundStretchRatio(0);
const MAX_STRETCH_FACTOR = boundStretchRatio(Infinity);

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
    'clipAPartialFadeOut',
    'clipBPartialFadeIn',
] as const;
const PARTIAL_FADE_OUT_KEYS = new Set(['fadeOutStartGain', 'fadeOutEndGain']);
const PARTIAL_FADE_IN_KEYS = new Set(['fadeInStartGain', 'fadeInEndGain']);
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
    clipAPartialFadeOut?: { fadeOutStartGain?: number; fadeOutEndGain?: number };
    clipBPartialFadeIn?: { fadeInStartGain?: number; fadeInEndGain?: number };
};

function isValidPartialFadeSide(value: unknown, allowedKeys: ReadonlySet<string>): boolean {
    if (!isRecord(value)) {
        return false;
    }
    return Object.entries(value).every(([key, entry]) => allowedKeys.has(key) && isNormalizedFadeGain(entry));
}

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
    if (value.clipBAudioSource !== undefined && !isValidAudioSource(value.clipBAudioSource)) {
        return false;
    }
    if (
        value.clipAPartialFadeOut !== undefined &&
        !isValidPartialFadeSide(value.clipAPartialFadeOut, PARTIAL_FADE_OUT_KEYS)
    ) {
        return false;
    }
    if (
        value.clipBPartialFadeIn !== undefined &&
        !isValidPartialFadeSide(value.clipBPartialFadeIn, PARTIAL_FADE_IN_KEYS)
    ) {
        return false;
    }
    return true;
}

function partialFadeSidesMatch(
    left: Record<string, unknown> | undefined,
    right: Record<string, unknown> | undefined
): boolean {
    return valuesEqual(left ?? {}, right ?? {});
}

function crossfadeSnapshotsEffectivelyMatch(left: CrossfadeSnapshot, right: CrossfadeSnapshot): boolean {
    return (
        left.clipAEndBeat === right.clipAEndBeat &&
        left.clipAFadeOutBeats === right.clipAFadeOutBeats &&
        left.clipBStartBeat === right.clipBStartBeat &&
        left.clipBFadeInBeats === right.clipBFadeInBeats &&
        left.clipBAudioOffsetBeats === right.clipBAudioOffsetBeats &&
        left.clipBMidiOffsetBeats === right.clipBMidiOffsetBeats &&
        isSameClipAudioSource(left.clipBAudioSource ?? {}, right.clipBAudioSource ?? {}) &&
        partialFadeSidesMatch(left.clipAPartialFadeOut, right.clipAPartialFadeOut) &&
        partialFadeSidesMatch(left.clipBPartialFadeIn, right.clipBPartialFadeIn)
    );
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
    return !crossfadeSnapshotsEffectivelyMatch(payload.expected, payload.replacement);
}

function optionalPresenceMatches(previous: CrossfadeSnapshot, next: CrossfadeSnapshot): boolean {
    const keys = [...OPTIONAL_NUMBER_KEYS, 'clipBAudioSource', 'clipAPartialFadeOut', 'clipBPartialFadeIn'] as const;
    return keys.every((key) => (previous[key] !== undefined) === (next[key] !== undefined));
}

function audioOffsetBoundsHold(previous: CrossfadeSnapshot, next: CrossfadeSnapshot, clipBDelta: number): boolean {
    if (previous.clipBAudioOffsetBeats === undefined || next.clipBAudioOffsetBeats === undefined) {
        return true;
    }
    if (clipBDelta === 0) {
        return next.clipBAudioOffsetBeats === previous.clipBAudioOffsetBeats;
    }
    const floor = Math.min(0, previous.clipBAudioOffsetBeats);
    const minOffset = Math.max(floor, previous.clipBAudioOffsetBeats + clipBDelta * MAX_STRETCH_FACTOR);
    const maxOffset = Math.max(floor, previous.clipBAudioOffsetBeats + clipBDelta * MIN_STRETCH_FACTOR);
    return next.clipBAudioOffsetBeats >= minOffset && next.clipBAudioOffsetBeats <= maxOffset;
}

function hasIllegalZeroPreRollRetreat(previous: CrossfadeSnapshot, clipBDelta: number): boolean {
    const prevBeatOffset = previous.clipBAudioOffsetBeats ?? 0;
    const prevSource = previous.clipBAudioSource;
    if (prevSource !== undefined && !Object.hasOwn(prevSource, 'audioOffsetSeconds') && prevBeatOffset <= 0) {
        return true;
    }
    if (prevSource !== undefined && typeof prevSource.audioOffsetSeconds === 'number') {
        return prevSource.audioOffsetSeconds <= 0 && clipBDelta !== 0;
    }
    return prevBeatOffset <= 0 && clipBDelta !== 0;
}

function crossfadeGeometryMatches(
    previous: CrossfadeSnapshot,
    next: CrossfadeSnapshot,
    durationBeats: number
): boolean {
    const halfDuration = durationBeats / 2;
    const overlap = next.clipAEndBeat - next.clipBStartBeat;
    return (
        next.clipAEndBeat === previous.clipAEndBeat + halfDuration &&
        next.clipBStartBeat <= previous.clipBStartBeat &&
        next.clipBStartBeat >= Math.max(0, previous.clipBStartBeat - halfDuration) &&
        overlap >= 0 &&
        next.clipAFadeOutBeats === overlap &&
        next.clipBFadeInBeats === overlap
    );
}

const REPEAT_GRID_FIELDS = ['audioLoopStartSeconds', 'audioLoopPassEntrySeconds', 'audioLoopPassOriginBeat'] as const;

type CanonicalRetreatInput = {
    prevSource: Record<string, unknown>;
    nextSource: Record<string, unknown>;
    prevEntry: number;
    nextEntry: number;
    nextUnwrapped: number;
    prevClipBStartBeat: number;
};

function repeatGridFieldsHold({
    prevSource,
    nextSource,
    prevEntry,
    prevClipBStartBeat,
}: Omit<CanonicalRetreatInput, 'nextEntry' | 'nextUnwrapped'>): boolean {
    const absentBefore = REPEAT_GRID_FIELDS.filter((field) => prevSource[field] === undefined);
    const presentMatch = REPEAT_GRID_FIELDS.every(
        (field) => prevSource[field] === undefined || nextSource[field] === prevSource[field]
    );
    if (!presentMatch) {
        return false;
    }
    if (absentBefore.every((field) => nextSource[field] === undefined)) {
        return true;
    }
    const defaults: Record<(typeof REPEAT_GRID_FIELDS)[number], number> = {
        audioLoopStartSeconds: prevEntry,
        audioLoopPassEntrySeconds: prevEntry,
        audioLoopPassOriginBeat: prevClipBStartBeat,
    };
    return (
        REPEAT_GRID_FIELDS.every((field) => nextSource[field] !== undefined) &&
        absentBefore.every((field) => nextSource[field] === defaults[field])
    );
}

function canonicalRetreatMatchesPrevious({
    prevSource,
    nextSource,
    prevEntry,
    nextEntry,
    nextUnwrapped,
    prevClipBStartBeat,
}: CanonicalRetreatInput): boolean {
    if (nextEntry > prevEntry) {
        return false;
    }
    const prevUnwrapped =
        typeof prevSource.audioUnwrappedOffsetSeconds === 'number' ? prevSource.audioUnwrappedOffsetSeconds : prevEntry;
    if (nextUnwrapped > prevUnwrapped) {
        return false;
    }
    return repeatGridFieldsHold({ prevSource, nextSource, prevEntry, prevClipBStartBeat });
}

function audioSourceRetreatHolds(previous: CrossfadeSnapshot, next: CrossfadeSnapshot, clipBDelta: number): boolean {
    if (next.clipBAudioSource !== undefined && !Object.hasOwn(next.clipBAudioSource, 'audioOffsetSeconds')) {
        return false;
    }
    if (clipBDelta === 0) {
        return isSameClipAudioSource(previous.clipBAudioSource ?? {}, next.clipBAudioSource ?? {});
    }
    if (next.clipBAudioSource === undefined) {
        return true;
    }
    const nextEntry = next.clipBAudioSource.audioOffsetSeconds;
    const nextUnwrapped = next.clipBAudioSource.audioUnwrappedOffsetSeconds;
    if (!isFiniteNumber(nextEntry) || nextEntry < 0 || !isFiniteNumber(nextUnwrapped)) {
        return false;
    }
    const prevSource = previous.clipBAudioSource;
    if (prevSource === undefined || typeof prevSource.audioOffsetSeconds !== 'number') {
        return true;
    }
    return canonicalRetreatMatchesPrevious({
        prevSource,
        nextSource: next.clipBAudioSource,
        prevEntry: prevSource.audioOffsetSeconds,
        nextEntry,
        nextUnwrapped,
        prevClipBStartBeat: previous.clipBStartBeat,
    });
}

function crossfadeLoopOriginAndMidiHold(
    previous: CrossfadeSnapshot,
    next: CrossfadeSnapshot,
    clipBDelta: number
): boolean {
    if (previous.clipBLoopOriginBeat !== undefined) {
        if (next.clipBAudioSource !== undefined || clipBDelta === 0) {
            if (next.clipBLoopOriginBeat !== previous.clipBLoopOriginBeat) {
                return false;
            }
        } else {
            const minAnchor = previous.clipBLoopOriginBeat + (clipBDelta - clipBDelta * MIN_STRETCH_FACTOR);
            const maxAnchor = previous.clipBLoopOriginBeat + (clipBDelta - clipBDelta * MAX_STRETCH_FACTOR);
            if (
                next.clipBLoopOriginBeat === undefined ||
                next.clipBLoopOriginBeat < minAnchor ||
                next.clipBLoopOriginBeat > maxAnchor
            ) {
                return false;
            }
        }
    }
    if (previous.clipBMidiOffsetBeats !== undefined) {
        const expectedMidiOffset = Math.max(0, previous.clipBMidiOffsetBeats + clipBDelta);
        return next.clipBMidiOffsetBeats === expectedMidiOffset;
    }
    return true;
}

function crossfadeTransitionMatches(
    previous: CrossfadeSnapshot,
    next: CrossfadeSnapshot,
    durationBeats: number
): boolean {
    const clipBDelta = next.clipBStartBeat - previous.clipBStartBeat;
    if (!crossfadeGeometryMatches(previous, next, durationBeats) || !optionalPresenceMatches(previous, next)) {
        return false;
    }
    if (next.clipAPartialFadeOut !== undefined && Object.keys(next.clipAPartialFadeOut).length > 0) {
        return false;
    }
    if (next.clipBPartialFadeIn !== undefined && Object.keys(next.clipBPartialFadeIn).length > 0) {
        return false;
    }
    return (
        audioSourceRetreatHolds(previous, next, clipBDelta) &&
        !hasIllegalZeroPreRollRetreat(previous, clipBDelta) &&
        audioOffsetBoundsHold(previous, next, clipBDelta) &&
        crossfadeLoopOriginAndMidiHold(previous, next, clipBDelta)
    );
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
