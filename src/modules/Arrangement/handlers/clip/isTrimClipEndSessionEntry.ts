import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type ClipLoopFieldsSnapshot } from '../../events/arrangementClipLoopFieldSnapshots';

const PAYLOAD_KEYS = ['clipId', 'newEndBeat', 'expectedEndBeat', 'loopChange'] as const;
const LOOP_CHANGE_KEYS = ['from', 'to'] as const;
const SNAPSHOT_KEYS = ['loopLength', 'loopOriginBeat'] as const;

type TrimClipEndPayload = {
    clipId: string;
    newEndBeat: number;
    expectedEndBeat?: number;
    loopChange?: { from: ClipLoopFieldsSnapshot; to: ClipLoopFieldsSnapshot };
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

/**
 * The end trim writes a loop field only by adding a length it played or an audio
 * head anchor, so its recorded change is a null-to-value transition (or the
 * reverse on undo). An anchor change always travels with the length that made
 * the trim write the loop at all.
 */
function isLoopChange(value: unknown): value is {
    from: ClipLoopFieldsSnapshot;
    to: ClipLoopFieldsSnapshot;
} {
    if (!isRecord(value) || !hasExactKeys(value, LOOP_CHANGE_KEYS)) {
        return false;
    }
    if (!isLoopFieldsSnapshot(value.from) || !isLoopFieldsSnapshot(value.to)) {
        return false;
    }
    const fromKeys = SNAPSHOT_KEYS.filter((key) => Object.hasOwn(value.from, key));
    if (fromKeys.length === 0) {
        return false;
    }
    const toHasSameKeys = SNAPSHOT_KEYS.every((key) => Object.hasOwn(value.from, key) === Object.hasOwn(value.to, key));
    if (!toHasSameKeys || (fromKeys.includes('loopOriginBeat') && !fromKeys.includes('loopLength'))) {
        return false;
    }
    let adds = 0;
    let removes = 0;
    for (const key of fromKeys) {
        const from = value.from[key];
        const to = value.to[key];
        if (Object.is(from, to)) {
            return false;
        }
        if (key === 'loopLength') {
            const addsLength = from === null && isFiniteNumber(to) && to > 0;
            const removesLength = isFiniteNumber(from) && from > 0 && to === null;
            if (!addsLength && !removesLength) {
                return false;
            }
            adds += addsLength ? 1 : 0;
            removes += removesLength ? 1 : 0;
            continue;
        }
        const addsAnchor = from === null && isFiniteNumber(to);
        const removesAnchor = isFiniteNumber(from) && to === null;
        if (!addsAnchor && !removesAnchor) {
            return false;
        }
        adds += addsAnchor ? 1 : 0;
        removes += removesAnchor ? 1 : 0;
    }
    return adds === 0 || removes === 0;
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

/**
 * A fresh trim records no loop fields: its inverse and redo capture the loop
 * change together, mirrored. Entries from before that capture carry none and
 * remain valid. The live trim law still checks the played length, which the
 * entry alone cannot prove.
 */
export function isTrimClipEndSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const inverseAction = entry.inverseAction;
    const redoAction = entry.redoAction;
    if (
        entry.action.type !== 'trimClipEnd' ||
        inverseAction === null ||
        inverseAction.type !== 'trimClipEnd' ||
        redoAction === undefined ||
        redoAction.type !== 'trimClipEnd'
    ) {
        return false;
    }
    const actionPayload = entry.action.payload;
    const inversePayload = inverseAction.payload;
    const redoPayload = redoAction.payload;
    if (
        !isTrimClipEndPayload(actionPayload, false) ||
        !isTrimClipEndPayload(inversePayload, true) ||
        !isTrimClipEndPayload(redoPayload, true)
    ) {
        return false;
    }
    const action = actionPayload;
    const inverse = inversePayload;
    const redo = redoPayload;
    if (inverse.clipId !== action.clipId || redo.clipId !== action.clipId) {
        return false;
    }
    const inverseChange = inverse.loopChange;
    const redoChange = redo.loopChange;
    if (inverseChange === undefined && redoChange === undefined) {
        return true;
    }
    if (inverseChange === undefined || redoChange === undefined) {
        return false;
    }
    return (
        valuesEqual(inverseChange.from, redoChange.to) &&
        valuesEqual(inverseChange.to, redoChange.from) &&
        redo.newEndBeat === action.newEndBeat &&
        inverse.newEndBeat === redo.expectedEndBeat &&
        inverse.expectedEndBeat === redo.newEndBeat
    );
}
