import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { clipLoopLengthStatesMatch } from './clipLoopLengthState';

const RESTORE_KEYS = ['clipId', 'expected', 'replacement'] as const;
const LOOP_STATE_KEYS = ['present', 'enabled', 'loopOriginBeat'] as const;
const LOOP_LENGTH_STATE_KEYS = ['present', 'value'] as const;
const SET_LOOP_KEYS = ['clipId', 'enabled'] as const;
const SET_LOOP_LENGTH_KEYS = ['clipId', 'loopLength'] as const;

type ClipLoopStateSnapshot = { present: boolean; enabled: boolean; loopOriginBeat?: number | null };
type ClipLoopLengthStateSnapshot = { present: boolean; value: number };

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    const ownKeys = Object.keys(value);
    return ownKeys.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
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
    if (Object.hasOwn(value, 'loopOriginBeat')) {
        const anchor = value.loopOriginBeat;
        return anchor === null || (typeof anchor === 'number' && Number.isFinite(anchor));
    }
    return true;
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

export function isSetClipLoopSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.action.type !== 'setClipLoop' ||
        entry.inverseAction?.type !== 'restoreClipLoop' ||
        entry.redoAction?.type !== 'restoreClipLoop'
    ) {
        return false;
    }
    const actionPayload = entry.action.payload;
    if (
        !isRecord(actionPayload) ||
        !hasExactKeys(actionPayload, SET_LOOP_KEYS) ||
        !isNonEmptyString(actionPayload.clipId) ||
        typeof actionPayload.enabled !== 'boolean'
    ) {
        return false;
    }
    const inverse = entry.inverseAction.payload;
    const redo = entry.redoAction.payload;
    if (!isRestoreClipLoopPayload(inverse) || !isRestoreClipLoopPayload(redo)) {
        return false;
    }
    const idsMatch = inverse.clipId === actionPayload.clipId && redo.clipId === actionPayload.clipId;
    const swapMatches =
        valuesEqual(inverse.expected, redo.replacement) && valuesEqual(inverse.replacement, redo.expected);
    if (!idsMatch || !swapMatches) {
        return false;
    }
    const next = inverse.expected;
    const previous = inverse.replacement;
    return (
        next.present &&
        next.enabled === actionPayload.enabled &&
        !Object.hasOwn(next, 'loopOriginBeat') &&
        previous.enabled !== actionPayload.enabled &&
        Object.hasOwn(previous, 'loopOriginBeat')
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

export function isSetClipLoopLengthSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.action.type !== 'setClipLoopLength' ||
        entry.inverseAction?.type !== 'restoreClipLoopLength' ||
        entry.redoAction?.type !== 'restoreClipLoopLength'
    ) {
        return false;
    }
    const actionPayload = entry.action.payload;
    if (
        !isRecord(actionPayload) ||
        !hasExactKeys(actionPayload, SET_LOOP_LENGTH_KEYS) ||
        !isNonEmptyString(actionPayload.clipId) ||
        typeof actionPayload.loopLength !== 'number' ||
        !Number.isFinite(actionPayload.loopLength) ||
        actionPayload.loopLength <= 0
    ) {
        return false;
    }
    const inverse = entry.inverseAction.payload;
    const redo = entry.redoAction.payload;
    if (!isRestoreClipLoopLengthPayload(inverse) || !isRestoreClipLoopLengthPayload(redo)) {
        return false;
    }
    const idsMatch = inverse.clipId === actionPayload.clipId && redo.clipId === actionPayload.clipId;
    const swapMatches =
        valuesEqual(inverse.expected, redo.replacement) && valuesEqual(inverse.replacement, redo.expected);
    return idsMatch && swapMatches && inverse.expected.present && inverse.expected.value === actionPayload.loopLength;
}
