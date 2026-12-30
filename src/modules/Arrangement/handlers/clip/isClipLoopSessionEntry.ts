import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { clipLoopLengthStatesMatch } from './clipLoopLengthState';

const RESTORE_KEYS = ['clipId', 'expected', 'replacement'] as const;
const LOOP_STATE_KEYS = ['present', 'enabled', 'loopOriginBeat', 'loopLength'] as const;
const LOOP_LENGTH_STATE_KEYS = ['present', 'value'] as const;
const SET_LOOP_KEYS = ['clipId', 'enabled'] as const;
const SET_LOOP_LENGTH_KEYS = ['clipId', 'loopLength'] as const;

type ClipLoopStateSnapshot = {
    present: boolean;
    enabled: boolean;
    loopOriginBeat?: number | null;
    loopLength?: number | null;
};
type ClipLoopLengthStateSnapshot = { present: boolean; value: number };

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    const ownKeys = Object.keys(value);
    return ownKeys.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isOptionalLoopAnchor(value: Record<string, unknown>): boolean {
    if (!Object.hasOwn(value, 'loopOriginBeat')) {
        return true;
    }
    const anchor = value.loopOriginBeat;
    return anchor === null || (typeof anchor === 'number' && Number.isFinite(anchor));
}

function isOptionalLoopLength(value: Record<string, unknown>): boolean {
    if (!Object.hasOwn(value, 'loopLength')) {
        return true;
    }
    const length = value.loopLength;
    return length === null || (typeof length === 'number' && Number.isFinite(length) && length > 0);
}

function isClipLoopState(value: unknown): value is ClipLoopStateSnapshot {
    if (!isRecord(value)) {
        return false;
    }
    const keysAllowed = Object.keys(value).every((key) => (LOOP_STATE_KEYS as readonly string[]).includes(key));
    if (!keysAllowed || typeof value.present !== 'boolean' || typeof value.enabled !== 'boolean') {
        return false;
    }
    if (!value.present && value.enabled) {
        return false;
    }
    return isOptionalLoopAnchor(value) && isOptionalLoopLength(value);
}

export function isRestoreClipLoopPayload(payload: unknown): payload is {
    clipId: string;
    expected: ClipLoopStateSnapshot;
    replacement: ClipLoopStateSnapshot;
} {
    if (!isRecord(payload) || !hasExactKeys(payload, RESTORE_KEYS) || !isNonEmptyString(payload.clipId)) {
        return false;
    }
    if (!isClipLoopState(payload.expected) || !isClipLoopState(payload.replacement)) {
        return false;
    }
    return payload.expected.enabled !== payload.replacement.enabled;
}

function isValidSetClipLoopPayload(payload: unknown): payload is { clipId: string; enabled: boolean } {
    return (
        isRecord(payload) &&
        hasExactKeys(payload, SET_LOOP_KEYS) &&
        isNonEmptyString(payload.clipId) &&
        typeof payload.enabled === 'boolean'
    );
}

function loopRestorePairMatches(
    clipId: string,
    inverse: { clipId: string; expected: ClipLoopStateSnapshot; replacement: ClipLoopStateSnapshot },
    redo: { clipId: string; expected: ClipLoopStateSnapshot; replacement: ClipLoopStateSnapshot }
): boolean {
    return (
        inverse.clipId === clipId &&
        redo.clipId === clipId &&
        valuesEqual(inverse.expected, redo.replacement) &&
        valuesEqual(inverse.replacement, redo.expected)
    );
}

function isLoopAnchorTransitionValid(
    enabled: boolean,
    next: ClipLoopStateSnapshot,
    previous: ClipLoopStateSnapshot
): boolean {
    if (
        !next.present ||
        next.enabled !== enabled ||
        previous.enabled === enabled ||
        !Object.hasOwn(previous, 'loopOriginBeat')
    ) {
        return false;
    }
    if (!Object.hasOwn(next, 'loopOriginBeat')) {
        return true;
    }
    if (enabled) {
        return typeof next.loopOriginBeat === 'number' && Number.isFinite(next.loopOriginBeat);
    }
    return next.loopOriginBeat === previous.loopOriginBeat;
}

/**
 * A loop length is recorded only when enabling writes one into a clip that had
 * none. No other toggle changes it, so snapshots carrying it must describe
 * exactly that enable; a disable cannot smuggle a length back.
 */
function isLoopLengthTransitionValid(
    enabled: boolean,
    next: ClipLoopStateSnapshot,
    previous: ClipLoopStateSnapshot
): boolean {
    const previousHasLength = Object.hasOwn(previous, 'loopLength');
    const nextHasLength = Object.hasOwn(next, 'loopLength');
    if (!previousHasLength && !nextHasLength) {
        return true;
    }
    return (
        previousHasLength &&
        nextHasLength &&
        enabled &&
        next.enabled &&
        !previous.enabled &&
        previous.loopLength === null &&
        typeof next.loopLength === 'number' &&
        next.loopLength > 0
    );
}

export function isSetClipLoopSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.action.type !== 'setClipLoop' ||
        entry.inverseAction?.type !== 'restoreClipLoop' ||
        entry.redoAction?.type !== 'restoreClipLoop' ||
        !isValidSetClipLoopPayload(entry.action.payload)
    ) {
        return false;
    }
    const { clipId, enabled } = entry.action.payload;
    const inverse = entry.inverseAction.payload;
    const redo = entry.redoAction.payload;
    if (!isRestoreClipLoopPayload(inverse) || !isRestoreClipLoopPayload(redo)) {
        return false;
    }
    return (
        loopRestorePairMatches(clipId, inverse, redo) &&
        isLoopAnchorTransitionValid(enabled, inverse.expected, inverse.replacement) &&
        isLoopLengthTransitionValid(enabled, inverse.expected, inverse.replacement)
    );
}

function isClipLoopLengthState(value: unknown): value is ClipLoopLengthStateSnapshot {
    if (
        !isRecord(value) ||
        !hasExactKeys(value, LOOP_LENGTH_STATE_KEYS) ||
        typeof value.present !== 'boolean' ||
        typeof value.value !== 'number' ||
        !Number.isFinite(value.value)
    ) {
        return false;
    }
    return value.present ? value.value > 0 : value.value === 0;
}

export function isRestoreClipLoopLengthPayload(payload: unknown): payload is {
    clipId: string;
    expected: ClipLoopLengthStateSnapshot;
    replacement: ClipLoopLengthStateSnapshot;
} {
    if (!isRecord(payload) || !hasExactKeys(payload, RESTORE_KEYS) || !isNonEmptyString(payload.clipId)) {
        return false;
    }
    if (!isClipLoopLengthState(payload.expected) || !isClipLoopLengthState(payload.replacement)) {
        return false;
    }
    return !clipLoopLengthStatesMatch(payload.expected, payload.replacement);
}

function isValidSetClipLoopLengthPayload(payload: unknown): payload is { clipId: string; loopLength: number } {
    return (
        isRecord(payload) &&
        hasExactKeys(payload, SET_LOOP_LENGTH_KEYS) &&
        isNonEmptyString(payload.clipId) &&
        typeof payload.loopLength === 'number' &&
        Number.isFinite(payload.loopLength) &&
        payload.loopLength > 0
    );
}

function loopLengthRestorePairMatches(
    clipId: string,
    inverse: { clipId: string; expected: ClipLoopLengthStateSnapshot; replacement: ClipLoopLengthStateSnapshot },
    redo: { clipId: string; expected: ClipLoopLengthStateSnapshot; replacement: ClipLoopLengthStateSnapshot }
): boolean {
    return (
        inverse.clipId === clipId &&
        redo.clipId === clipId &&
        valuesEqual(inverse.expected, redo.replacement) &&
        valuesEqual(inverse.replacement, redo.expected)
    );
}

export function isSetClipLoopLengthSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.action.type !== 'setClipLoopLength' ||
        entry.inverseAction?.type !== 'restoreClipLoopLength' ||
        entry.redoAction?.type !== 'restoreClipLoopLength' ||
        !isValidSetClipLoopLengthPayload(entry.action.payload)
    ) {
        return false;
    }
    const { clipId, loopLength } = entry.action.payload;
    const inverse = entry.inverseAction.payload;
    const redo = entry.redoAction.payload;
    if (!isRestoreClipLoopLengthPayload(inverse) || !isRestoreClipLoopLengthPayload(redo)) {
        return false;
    }
    return (
        loopLengthRestorePairMatches(clipId, inverse, redo) &&
        inverse.expected.present &&
        inverse.expected.value === loopLength
    );
}
