import { holdsLoopAnchorBeat } from '#/utils/clipLoopOrigin';
import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type ClipStretchStateSnapshot } from '../../events/arrangementClipAppActions';
import { effectiveStretchRate } from '../../useCases/clipStretch/effectiveStretchRate';
import { clampRatio } from '../../useCases/clipStretch/helpers';
import {
    STRETCH_CANONICAL_SOURCE_KEYS,
    STRETCH_LOOP_KEYS,
    STRETCH_LOOP_STATE_KEYS,
    STRETCH_SOURCE_KEYS,
} from '../../useCases/clipStretch/planStretchLoopFields';

const RESTORE_KEYS = ['clipId', 'expected', 'replacement'] as const;
const SNAPSHOT_KEYS = ['startBeat', 'endBeat', 'mode', 'ratio'] as const;
const SNAPSHOT_LOOP_KEYS = STRETCH_LOOP_STATE_KEYS;
const NULLABLE_STRETCH_FIELD_KEYS: readonly string[] = STRETCH_CANONICAL_SOURCE_KEYS;
const FIELD_KEYS = ['present', 'value'] as const;
const SET_MODE_KEYS = ['clipId', 'mode'] as const;
const SET_RATIO_KEYS = ['clipId', 'ratio'] as const;
const FIT_KEYS = ['clipId', 'targetBeats'] as const;
const STRETCH_MODES = ['off', 'repitch', 'timestretch'] as const;

type StretchMode = (typeof STRETCH_MODES)[number];

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    const ownKeys = Object.keys(value);
    return ownKeys.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isStretchMode(value: unknown): value is StretchMode {
    return typeof value === 'string' && (STRETCH_MODES as readonly string[]).includes(value);
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isStretchModeField(value: unknown): boolean {
    if (!isRecord(value) || !hasExactKeys(value, FIELD_KEYS) || typeof value.present !== 'boolean') {
        return false;
    }
    if (!isStretchMode(value.value)) {
        return false;
    }
    return value.present || value.value === 'off';
}

function isStretchRatioField(value: unknown): boolean {
    if (!isRecord(value) || !hasExactKeys(value, FIELD_KEYS) || typeof value.present !== 'boolean') {
        return false;
    }
    if (!isFiniteNumber(value.value) || value.value <= 0) {
        return false;
    }
    return value.present || value.value === 1;
}

function hasValidOptionalStretchLoopFields(value: Record<string, unknown>): boolean {
    for (const key of SNAPSHOT_LOOP_KEYS) {
        if (!Object.hasOwn(value, key)) {
            continue;
        }
        const field = value[key];
        if (field === null) {
            if (NULLABLE_STRETCH_FIELD_KEYS.includes(key)) {
                continue;
            }
            return false;
        }
        if (!isFiniteNumber(field) || (key === 'loopLength' && field <= 0)) {
            return false;
        }
    }
    return true;
}

function isClipStretchStateSnapshot(value: unknown): value is ClipStretchStateSnapshot {
    if (!isRecord(value)) {
        return false;
    }
    const allowedKeys: readonly string[] = [...SNAPSHOT_KEYS, ...SNAPSHOT_LOOP_KEYS];
    if (
        !SNAPSHOT_KEYS.every((key) => Object.hasOwn(value, key)) ||
        !Object.keys(value).every((key) => allowedKeys.includes(key))
    ) {
        return false;
    }
    if (!isFiniteNumber(value.startBeat) || !isFiniteNumber(value.endBeat)) {
        return false;
    }
    return (
        value.startBeat >= 0 &&
        value.endBeat > value.startBeat &&
        hasValidOptionalStretchLoopFields(value) &&
        isStretchModeField(value.mode) &&
        isStretchRatioField(value.ratio)
    );
}

function readStretchCore(snapshot: ClipStretchStateSnapshot) {
    const { startBeat, endBeat, mode, ratio } = snapshot;
    return { startBeat, endBeat, mode, ratio };
}

type CanonicalSourceTransition = 'absent' | 'present' | 'invalid';

function canonicalSourceTransition(
    previous: ClipStretchStateSnapshot,
    next: ClipStretchStateSnapshot
): CanonicalSourceTransition {
    const carriesSourceField = STRETCH_SOURCE_KEYS.some(
        (key) => previous[key] !== undefined || next[key] !== undefined
    );
    if (!carriesSourceField) {
        return 'absent';
    }
    for (const key of STRETCH_CANONICAL_SOURCE_KEYS) {
        if (previous[key] !== null || !isFiniteNumber(next[key])) {
            return 'invalid';
        }
    }
    return 'present';
}

function scaledLoopFieldMatches(
    previous: ClipStretchStateSnapshot,
    next: ClipStretchStateSnapshot,
    key: (typeof STRETCH_LOOP_KEYS)[number],
    factor: number
): boolean {
    const before = previous[key];
    const after = next[key];
    if (typeof before !== 'number' || typeof after !== 'number') {
        return false;
    }
    if (key === 'loopLength') {
        const scaled = before * factor;
        return scaled > 0 && Object.is(after, scaled);
    }
    const scaled = previous.startBeat + (before - previous.startBeat) * factor;
    return holdsLoopAnchorBeat(after, scaled);
}

/** The loop fields a stretch changes must scale by the effective source-rate ratio. */
function stretchLoopTransitionValid(previous: ClipStretchStateSnapshot, next: ClipStretchStateSnapshot): boolean {
    const previousKeys = SNAPSHOT_LOOP_KEYS.filter((key) => previous[key] !== undefined);
    const nextKeys = SNAPSHOT_LOOP_KEYS.filter((key) => next[key] !== undefined);
    if (previousKeys.length !== nextKeys.length || previousKeys.some((key) => next[key] === undefined)) {
        return false;
    }
    const sourceTransition = canonicalSourceTransition(previous, next);
    if (sourceTransition === 'invalid') {
        return false;
    }
    if (previousKeys.length === 0 && sourceTransition === 'absent') {
        return true;
    }
    const factor =
        effectiveStretchRate(previous.mode.value, previous.ratio.value) /
        effectiveStretchRate(next.mode.value, next.ratio.value);
    if (!Number.isFinite(factor) || factor <= 0 || factor === 1) {
        return false;
    }
    if (
        sourceTransition === 'present' &&
        (!isFiniteNumber(next.audioLoopPassOriginBeat) ||
            !holdsLoopAnchorBeat(next.audioLoopPassOriginBeat, previous.startBeat))
    ) {
        return false;
    }
    const keysToScale = STRETCH_LOOP_KEYS.filter((key) =>
        sourceTransition === 'present' && key === 'audioLoopPassOriginBeat' ? false : previousKeys.includes(key)
    );
    return keysToScale.every((key) => scaledLoopFieldMatches(previous, next, key, factor));
}

export function isRestoreClipStretchStatePayload(payload: unknown): payload is {
    clipId: string;
    expected: ClipStretchStateSnapshot;
    replacement: ClipStretchStateSnapshot;
} {
    if (!isRecord(payload) || !hasExactKeys(payload, RESTORE_KEYS) || !isNonEmptyString(payload.clipId)) {
        return false;
    }
    if (!isClipStretchStateSnapshot(payload.expected) || !isClipStretchStateSnapshot(payload.replacement)) {
        return false;
    }
    return (
        payload.expected.startBeat === payload.replacement.startBeat &&
        !valuesEqual(payload.expected, payload.replacement)
    );
}

function extractStretchPair(
    entry: HandlerSessionActionEntry,
    clipId: string
): { previous: ClipStretchStateSnapshot; next: ClipStretchStateSnapshot } | null {
    if (
        entry.inverseAction?.type !== 'restoreClipStretchState' ||
        entry.redoAction?.type !== 'restoreClipStretchState'
    ) {
        return null;
    }
    const inverse = entry.inverseAction.payload;
    const redo = entry.redoAction.payload;
    if (!isRestoreClipStretchStatePayload(inverse) || !isRestoreClipStretchStatePayload(redo)) {
        return null;
    }
    const idsMatch = inverse.clipId === clipId && redo.clipId === clipId;
    const swapMatches =
        valuesEqual(inverse.expected, redo.replacement) && valuesEqual(inverse.replacement, redo.expected);
    if (!idsMatch || !swapMatches) {
        return null;
    }
    return { previous: inverse.replacement, next: inverse.expected };
}

export function isSetClipStretchModeSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'setClipStretchMode') {
        return false;
    }
    const payload = entry.action.payload;
    if (
        !isRecord(payload) ||
        !hasExactKeys(payload, SET_MODE_KEYS) ||
        !isNonEmptyString(payload.clipId) ||
        !isStretchMode(payload.mode)
    ) {
        return false;
    }
    const pair = extractStretchPair(entry, payload.clipId);
    if (!pair || pair.previous.mode.value === payload.mode) {
        return false;
    }
    const expectedNext = {
        ...readStretchCore(pair.previous),
        mode: { present: true, value: payload.mode },
    };
    return (
        valuesEqual(readStretchCore(pair.next), expectedNext) && stretchLoopTransitionValid(pair.previous, pair.next)
    );
}

export function isSetClipStretchRatioSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'setClipStretchRatio') {
        return false;
    }
    const payload = entry.action.payload;
    if (
        !isRecord(payload) ||
        !hasExactKeys(payload, SET_RATIO_KEYS) ||
        !isNonEmptyString(payload.clipId) ||
        !isFiniteNumber(payload.ratio)
    ) {
        return false;
    }
    const pair = extractStretchPair(entry, payload.clipId);
    if (!pair) {
        return false;
    }
    const clampedRatio = clampRatio(payload.ratio);
    if (pair.previous.ratio.value === clampedRatio) {
        return false;
    }
    let expectedEndBeat = pair.previous.endBeat;
    if (pair.previous.mode.present && pair.previous.mode.value === 'repitch') {
        expectedEndBeat =
            pair.previous.startBeat +
            ((pair.previous.endBeat - pair.previous.startBeat) * pair.previous.ratio.value) / clampedRatio;
    }
    const expectedNext: ClipStretchStateSnapshot = {
        startBeat: pair.previous.startBeat,
        endBeat: expectedEndBeat,
        mode: pair.previous.mode,
        ratio: { present: true, value: clampedRatio },
    };
    return (
        valuesEqual(readStretchCore(pair.next), expectedNext) && stretchLoopTransitionValid(pair.previous, pair.next)
    );
}

function matchesExpectedFitTransition(
    previous: ClipStretchStateSnapshot,
    next: ClipStretchStateSnapshot,
    expectedNext: ClipStretchStateSnapshot
): boolean {
    return (
        !valuesEqual(previous, expectedNext) &&
        valuesEqual(readStretchCore(next), expectedNext) &&
        stretchLoopTransitionValid(previous, next)
    );
}

export function isFitClipToBeatsSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'fitClipToBeats') {
        return false;
    }
    const payload = entry.action.payload;
    if (
        !isRecord(payload) ||
        !hasExactKeys(payload, FIT_KEYS) ||
        !isNonEmptyString(payload.clipId) ||
        !isFiniteNumber(payload.targetBeats) ||
        payload.targetBeats <= 0
    ) {
        return false;
    }
    const pair = extractStretchPair(entry, payload.clipId);
    if (!pair) {
        return false;
    }
    const { previous, next } = pair;
    const ratio = clampRatio(((previous.endBeat - previous.startBeat) * previous.ratio.value) / payload.targetBeats);
    let expectedMode = previous.mode;
    if (previous.mode.present && previous.mode.value === 'off') {
        expectedMode = { present: true, value: 'repitch' };
    }
    const expectedNext: ClipStretchStateSnapshot = {
        startBeat: previous.startBeat,
        endBeat: previous.startBeat + payload.targetBeats,
        mode: expectedMode,
        ratio: { present: true, value: ratio },
    };
    return matchesExpectedFitTransition(previous, next, expectedNext);
}
