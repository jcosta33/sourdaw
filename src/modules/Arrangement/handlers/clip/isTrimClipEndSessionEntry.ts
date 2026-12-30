import { type AppAction, type ForwardOrigin, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type ClipLoopFieldsSnapshot } from '../../events/arrangementClipLoopFieldSnapshots';

const PAYLOAD_KEYS = ['clipId', 'newEndBeat', 'expectedEndBeat', 'loopChange'] as const;
const LOOP_CHANGE_KEYS = ['from', 'to'] as const;
const SNAPSHOT_KEYS = ['loopLength', 'loopOriginBeat'] as const;

type LoopFieldKey = (typeof SNAPSHOT_KEYS)[number];
type TrimClipEndPayload = {
    clipId: string;
    newEndBeat: number;
    expectedEndBeat?: number;
    loopChange?: TrimClipEndLoopChange;
};
type TrimClipEndLoopChange = { from: ClipLoopFieldsSnapshot; to: ClipLoopFieldsSnapshot };
type TrimClipEndLoopChangeDirection = 'addition' | 'removal';
type TrimClipEndAction = Extract<AppAction, { type: 'trimClipEnd' }>;
type TrimClipEndTransition = {
    action: TrimClipEndPayload;
    inverse: TrimClipEndPayload;
    redo?: TrimClipEndPayload;
    forwardOrigin?: ForwardOrigin;
};

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isLoopFieldsSnapshot(value: unknown): value is ClipLoopFieldsSnapshot {
    if (!isRecord(value)) {
        return false;
    }
    const allowedKeys: readonly string[] = SNAPSHOT_KEYS;
    if (!Object.keys(value).every((key) => allowedKeys.includes(key))) {
        return false;
    }
    if (Object.hasOwn(value, 'loopLength')) {
        const length = value.loopLength;
        if (length !== null && !(isFiniteNumber(length) && length > 0)) {
            return false;
        }
    }
    if (Object.hasOwn(value, 'loopOriginBeat')) {
        const anchor = value.loopOriginBeat;
        if (anchor !== null && !isFiniteNumber(anchor)) {
            return false;
        }
    }
    return true;
}

function hasSameLoopFieldKeys(from: ClipLoopFieldsSnapshot, to: ClipLoopFieldsSnapshot): boolean {
    const fromKeys = SNAPSHOT_KEYS.filter((key) => Object.hasOwn(from, key));
    const toKeys = SNAPSHOT_KEYS.filter((key) => Object.hasOwn(to, key));
    return fromKeys.length > 0 && fromKeys.length === toKeys.length && fromKeys.every((key) => toKeys.includes(key));
}

function hasAnchorOnlyChange(from: ClipLoopFieldsSnapshot): boolean {
    return Object.hasOwn(from, 'loopOriginBeat') && !Object.hasOwn(from, 'loopLength');
}

function addsLoopField(key: LoopFieldKey, from: number | null | undefined, to: number | null | undefined): boolean {
    if (from !== null) {
        return false;
    }
    return key === 'loopLength' ? isFiniteNumber(to) && to > 0 : isFiniteNumber(to);
}

function removesLoopField(key: LoopFieldKey, from: number | null | undefined, to: number | null | undefined): boolean {
    if (to !== null) {
        return false;
    }
    return key === 'loopLength' ? isFiniteNumber(from) && from > 0 : isFiniteNumber(from);
}

/**
 * The end trim writes a loop field only by adding a length it played or an audio
 * head anchor, so its recorded change is a null-to-value transition (or the
 * reverse on undo). Every field moves the same way, and an anchor change always
 * travels with the length that made the trim write the loop at all. The
 * direction lets each recorded leg require the side it may lawfully perform.
 */
export function readTrimClipEndLoopChangeDirection(value: unknown): TrimClipEndLoopChangeDirection | null {
    if (!isRecord(value) || !hasExactKeys(value, LOOP_CHANGE_KEYS)) {
        return null;
    }
    const from = value.from;
    const to = value.to;
    if (!isLoopFieldsSnapshot(from) || !isLoopFieldsSnapshot(to)) {
        return null;
    }
    if (!hasSameLoopFieldKeys(from, to) || hasAnchorOnlyChange(from)) {
        return null;
    }
    const keys = SNAPSHOT_KEYS.filter((key) => Object.hasOwn(from, key));
    if (keys.every((key) => addsLoopField(key, from[key], to[key]))) {
        return 'addition';
    }
    if (keys.every((key) => removesLoopField(key, from[key], to[key]))) {
        return 'removal';
    }
    return null;
}

function isLoopChange(value: unknown): value is TrimClipEndLoopChange {
    return readTrimClipEndLoopChangeDirection(value) !== null;
}

function isTrimClipEndPayload(value: unknown, allowLoopChange: boolean): value is TrimClipEndPayload {
    if (!isRecord(value)) {
        return false;
    }
    const allowedKeys: readonly string[] = PAYLOAD_KEYS;
    if (!Object.keys(value).every((key) => allowedKeys.includes(key))) {
        return false;
    }
    if (!isNonEmptyString(value.clipId) || !isFiniteNumber(value.newEndBeat)) {
        return false;
    }
    if (Object.hasOwn(value, 'expectedEndBeat') && !isFiniteNumber(value.expectedEndBeat)) {
        return false;
    }
    if (Object.hasOwn(value, 'loopChange')) {
        return allowLoopChange && isLoopChange(value.loopChange);
    }
    return true;
}

function isTrimClipEndAction(action: AppAction | null | undefined): action is TrimClipEndAction {
    return action?.type === 'trimClipEnd';
}

function readTrimClipEndTransition(entry: HandlerSessionActionEntry): TrimClipEndTransition | null {
    const { action, inverseAction, redoAction, forwardOrigin } = entry;
    if (!isTrimClipEndAction(action) || !isTrimClipEndAction(inverseAction)) {
        return null;
    }
    if (redoAction !== undefined && !isTrimClipEndAction(redoAction)) {
        return null;
    }
    const actionPayload = action.payload;
    const inversePayload = inverseAction.payload;
    if (
        !isTrimClipEndPayload(actionPayload, forwardOrigin === 'revert') ||
        !isTrimClipEndPayload(inversePayload, true)
    ) {
        return null;
    }
    if (redoAction === undefined) {
        return { action: actionPayload, inverse: inversePayload, forwardOrigin };
    }
    const redoPayload = redoAction.payload;
    if (!isTrimClipEndPayload(redoPayload, true)) {
        return null;
    }
    return { action: actionPayload, inverse: inversePayload, redo: redoPayload, forwardOrigin };
}

function areMirroredLoopChanges(left: TrimClipEndLoopChange, right: TrimClipEndLoopChange): boolean {
    return valuesEqual(left.from, right.to) && valuesEqual(left.to, right.from);
}

function readFreshForwardLoopChangeState(
    inverseChange: TrimClipEndLoopChange | undefined,
    redoChange: TrimClipEndLoopChange | undefined
): 'none' | 'valid' | 'invalid' {
    if (inverseChange === undefined && redoChange === undefined) {
        return 'none';
    }
    if (inverseChange === undefined || redoChange === undefined) {
        return 'invalid';
    }
    if (
        readTrimClipEndLoopChangeDirection(inverseChange) !== 'removal' ||
        readTrimClipEndLoopChangeDirection(redoChange) !== 'addition'
    ) {
        return 'invalid';
    }
    return areMirroredLoopChanges(inverseChange, redoChange) ? 'valid' : 'invalid';
}

function readRecordedForwardLoopChangeState(
    actionChange: TrimClipEndLoopChange,
    inverseChange: TrimClipEndLoopChange | undefined,
    redoChange: TrimClipEndLoopChange | undefined
): 'valid' | 'invalid' {
    if (inverseChange === undefined || redoChange === undefined) {
        return 'invalid';
    }
    const direction = readTrimClipEndLoopChangeDirection(actionChange);
    if (direction === null) {
        return 'invalid';
    }
    const inverseDirection = direction === 'addition' ? 'removal' : 'addition';
    if (readTrimClipEndLoopChangeDirection(inverseChange) !== inverseDirection) {
        return 'invalid';
    }
    if (!areMirroredLoopChanges(inverseChange, actionChange) || !valuesEqual(actionChange, redoChange)) {
        return 'invalid';
    }
    return 'valid';
}

function readLoopChangeState(
    action: TrimClipEndPayload,
    inverse: TrimClipEndPayload,
    redo: TrimClipEndPayload | undefined,
    forwardOrigin: ForwardOrigin | undefined
): 'none' | 'valid' | 'invalid' {
    const actionChange = action.loopChange;
    const inverseChange = inverse.loopChange;
    const redoChange = redo?.loopChange;
    if (forwardOrigin === 'revert') {
        if (actionChange === undefined) {
            return inverseChange === undefined && redoChange === undefined ? 'none' : 'invalid';
        }
        return readRecordedForwardLoopChangeState(actionChange, inverseChange, redoChange);
    }
    if (actionChange !== undefined) {
        return 'invalid';
    }
    return readFreshForwardLoopChangeState(inverseChange, redoChange);
}

function matchesTrimClipEndLegs(
    action: TrimClipEndPayload,
    inverse: TrimClipEndPayload,
    redo: TrimClipEndPayload
): boolean {
    const inverseExpected = inverse.expectedEndBeat;
    const redoExpected = redo.expectedEndBeat;
    if (inverseExpected === undefined || redoExpected === undefined) {
        return false;
    }
    const writtenMatches =
        Object.is(inverseExpected, action.newEndBeat) || Object.is(inverseExpected, inverse.newEndBeat);
    return (
        Object.is(inverse.newEndBeat, redoExpected) &&
        Object.is(redo.newEndBeat, action.newEndBeat) &&
        writtenMatches &&
        (action.expectedEndBeat === undefined || Object.is(inverse.newEndBeat, action.expectedEndBeat))
    );
}

function isTrimClipEndTransitionValid({ action, inverse, redo, forwardOrigin }: TrimClipEndTransition): boolean {
    if (inverse.clipId !== action.clipId || (redo !== undefined && redo.clipId !== action.clipId)) {
        return false;
    }
    const loopChangeState = readLoopChangeState(action, inverse, redo, forwardOrigin);
    if (loopChangeState === 'invalid') {
        return false;
    }
    if (redo === undefined) {
        // Only an unguarded inverse from legacy history may arrive without its redo.
        return (
            loopChangeState === 'none' && action.expectedEndBeat === undefined && inverse.expectedEndBeat === undefined
        );
    }
    return matchesTrimClipEndLegs(action, inverse, redo);
}

/**
 * A fresh trim records no loop fields: its inverse and redo capture the loop
 * change together, mirrored. Entries from before that capture carry none and
 * remain valid, including legacy inverse-only entries whose redo is absent;
 * those may carry no loop-field change. The live trim law still checks the
 * played length, which the entry alone cannot prove.
 */
export function isTrimClipEndSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.inverseAction === null) {
        return (
            entry.redoAction === undefined &&
            entry.action.type === 'trimClipEnd' &&
            isTrimClipEndPayload(entry.action.payload, false)
        );
    }
    const transition = readTrimClipEndTransition(entry);
    return transition !== null && isTrimClipEndTransitionValid(transition);
}
