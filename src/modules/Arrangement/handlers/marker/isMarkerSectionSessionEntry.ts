import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import {
    clampMarkerBeat,
    clampSectionStartBeat,
    computeReorderedSectionPair,
    computeResizedSectionSpan,
} from '../../models/MarkerSectionBeats';

type GuardedSectionBeats = {
    sectionId: string;
    startBeat: number;
    endBeat: number;
    index: number;
    expectedStartBeat: number;
    expectedEndBeat: number;
};

type MovePayloadKeys = {
    idKey: string;
    beatKey: string;
    expectedBeatKey: string;
    allowedKeys: ReadonlySet<string>;
};

type MovePayload = {
    id: string;
    beat: number;
    expectedBeat: number | undefined;
};

type ResizePayload = {
    sectionId: string;
    startBeat: number;
    endBeat: number;
    expectedStartBeat: number | undefined;
    expectedEndBeat: number | undefined;
};

type ReorderPayload = {
    sectionId: string;
    direction: 'left' | 'right';
    expectedNeighborId: string | undefined;
};

const RESTORE_SECTION_PAYLOAD_KEYS = ['sections'] as const;
const RESTORE_SECTION_ITEM_KEYS = [
    'sectionId',
    'startBeat',
    'endBeat',
    'index',
    'expectedStartBeat',
    'expectedEndBeat',
] as const;
const RESIZE_PAYLOAD_KEYS = new Set(['sectionId', 'startBeat', 'endBeat', 'expectedStartBeat', 'expectedEndBeat']);
const REORDER_PAYLOAD_KEYS = new Set(['sectionId', 'direction', 'expectedNeighborId']);

const MOVE_MARKER_KEYS: MovePayloadKeys = {
    idKey: 'markerId',
    beatKey: 'beat',
    expectedBeatKey: 'expectedBeat',
    allowedKeys: new Set(['markerId', 'beat', 'expectedBeat']),
};

const MOVE_SECTION_KEYS: MovePayloadKeys = {
    idKey: 'sectionId',
    beatKey: 'startBeat',
    expectedBeatKey: 'expectedStartBeat',
    allowedKeys: new Set(['sectionId', 'startBeat', 'expectedStartBeat']),
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (!isRecord(value)) {
        return false;
    }
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
    return isFiniteNumber(value) && value >= 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isDenseArray(value: unknown): value is unknown[] {
    if (!Array.isArray(value)) {
        return false;
    }
    for (let i = 0; i < value.length; i += 1) {
        if (!Object.hasOwn(value, i)) {
            return false;
        }
    }
    return true;
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
    const ownKeys = Object.keys(record);
    return ownKeys.length === keys.length && keys.every((key) => Object.hasOwn(record, key));
}

function hasOnlyAllowedKeys(record: Record<string, unknown>, allowedKeys: ReadonlySet<string>): boolean {
    return Object.keys(record).every((key) => allowedKeys.has(key));
}

function isOptionalFiniteNumber(value: unknown): value is number | undefined {
    return value === undefined || isFiniteNumber(value);
}

function decodeRestoreSectionBeatsItem(value: unknown): GuardedSectionBeats | null {
    if (!isPlainRecord(value) || !hasExactKeys(value, RESTORE_SECTION_ITEM_KEYS)) {
        return null;
    }
    const { sectionId, startBeat, endBeat, index, expectedStartBeat, expectedEndBeat } = value;
    if (
        !isNonEmptyString(sectionId) ||
        !isFiniteNumber(startBeat) ||
        !isFiniteNumber(endBeat) ||
        !isNonNegativeSafeInteger(index) ||
        !isFiniteNumber(expectedStartBeat) ||
        !isFiniteNumber(expectedEndBeat)
    ) {
        return null;
    }
    return { sectionId, startBeat, endBeat, index, expectedStartBeat, expectedEndBeat };
}

function decodeRestoreSectionBeatsPayload(payload: unknown): GuardedSectionBeats[] | null {
    if (!isPlainRecord(payload) || !hasExactKeys(payload, RESTORE_SECTION_PAYLOAD_KEYS)) {
        return null;
    }
    const rawSections = payload.sections;
    if (!isDenseArray(rawSections) || rawSections.length === 0) {
        return null;
    }

    const decoded: GuardedSectionBeats[] = [];
    const seenIds = new Set<string>();
    const seenIndices = new Set<number>();
    for (const rawItem of rawSections) {
        const item = decodeRestoreSectionBeatsItem(rawItem);
        if (!item || seenIds.has(item.sectionId) || seenIndices.has(item.index)) {
            return null;
        }
        seenIds.add(item.sectionId);
        seenIndices.add(item.index);
        decoded.push(item);
    }
    return decoded;
}

function decodeMovePayload(payload: unknown, keys: MovePayloadKeys): MovePayload | null {
    if (!isPlainRecord(payload) || !hasOnlyAllowedKeys(payload, keys.allowedKeys)) {
        return null;
    }
    const id = payload[keys.idKey];
    const beat = payload[keys.beatKey];
    const expectedBeat = payload[keys.expectedBeatKey];
    if (!isNonEmptyString(id) || !isFiniteNumber(beat)) {
        return null;
    }
    if (expectedBeat !== undefined && !isNonNegativeFiniteNumber(expectedBeat)) {
        return null;
    }
    return { id, beat, expectedBeat };
}

function matchesMovePair(
    forward: MovePayload,
    inverse: MovePayload,
    redo: MovePayload,
    clampBeat: (value: number) => number
): boolean {
    const idsAndBoundsMatch =
        inverse.id === forward.id &&
        redo.id === forward.id &&
        inverse.beat >= 0 &&
        redo.beat >= 0 &&
        inverse.expectedBeat !== undefined &&
        redo.expectedBeat !== undefined;
    if (!idsAndBoundsMatch) {
        return false;
    }

    const writtenBeat = clampBeat(forward.beat);
    const replayMatches =
        Object.is(inverse.expectedBeat, writtenBeat) &&
        Object.is(redo.beat, writtenBeat) &&
        Object.is(redo.expectedBeat, inverse.beat);
    if (!replayMatches) {
        return false;
    }
    return forward.expectedBeat === undefined || Object.is(inverse.beat, forward.expectedBeat);
}

function isMoveSessionEntry(
    entry: HandlerSessionActionEntry,
    actionType: 'moveMarker' | 'moveSection',
    keys: MovePayloadKeys,
    clampBeat: (value: number) => number
): boolean {
    if (entry.action.type !== actionType) {
        return false;
    }
    const forward = decodeMovePayload(entry.action.payload, keys);
    if (!forward) {
        return false;
    }
    if (entry.inverseAction === null) {
        return entry.redoAction === undefined;
    }
    if (entry.inverseAction.type !== actionType || entry.redoAction?.type !== actionType) {
        return false;
    }
    const inverse = decodeMovePayload(entry.inverseAction.payload, keys);
    const redo = decodeMovePayload(entry.redoAction.payload, keys);
    return inverse !== null && redo !== null && matchesMovePair(forward, inverse, redo, clampBeat);
}

function decodeResizePayload(payload: unknown): ResizePayload | null {
    if (!isPlainRecord(payload) || !hasOnlyAllowedKeys(payload, RESIZE_PAYLOAD_KEYS)) {
        return null;
    }
    const { sectionId, startBeat, endBeat, expectedStartBeat, expectedEndBeat } = payload;
    if (
        !isNonEmptyString(sectionId) ||
        !isFiniteNumber(startBeat) ||
        !isFiniteNumber(endBeat) ||
        !isOptionalFiniteNumber(expectedStartBeat) ||
        !isOptionalFiniteNumber(expectedEndBeat)
    ) {
        return null;
    }
    return { sectionId, startBeat, endBeat, expectedStartBeat, expectedEndBeat };
}

function decodeReorderPayload(payload: unknown): ReorderPayload | null {
    if (!isPlainRecord(payload) || !hasOnlyAllowedKeys(payload, REORDER_PAYLOAD_KEYS)) {
        return null;
    }
    const { sectionId, direction, expectedNeighborId } = payload;
    if (!isNonEmptyString(sectionId) || (direction !== 'left' && direction !== 'right')) {
        return null;
    }
    if (expectedNeighborId !== undefined && !isNonEmptyString(expectedNeighborId)) {
        return null;
    }
    return { sectionId, direction, expectedNeighborId };
}

function matchesSpan(actualStart: number, actualEnd: number, expectedStart: number, expectedEnd: number): boolean {
    return Object.is(actualStart, expectedStart) && Object.is(actualEnd, expectedEnd);
}

function decodeRestoreSectionPair(
    entry: HandlerSessionActionEntry,
    expectedLength: number
): { inverse: GuardedSectionBeats[]; redo: GuardedSectionBeats[] } | null {
    if (entry.inverseAction?.type !== 'restoreSectionBeats' || entry.redoAction?.type !== 'restoreSectionBeats') {
        return null;
    }
    const inverse = decodeRestoreSectionBeatsPayload(entry.inverseAction.payload);
    const redo = decodeRestoreSectionBeatsPayload(entry.redoAction.payload);
    if (!inverse || !redo || inverse.length !== expectedLength || redo.length !== expectedLength) {
        return null;
    }
    return { inverse, redo };
}

function matchesResizePair(forward: ResizePayload, inv: GuardedSectionBeats, red: GuardedSectionBeats): boolean {
    if (inv.sectionId !== forward.sectionId || red.sectionId !== forward.sectionId || inv.index !== red.index) {
        return false;
    }
    const written = computeResizedSectionSpan(forward.startBeat, forward.endBeat, inv.endBeat - inv.startBeat);
    const spansMatch =
        matchesSpan(inv.expectedStartBeat, inv.expectedEndBeat, written.startBeat, written.endBeat) &&
        matchesSpan(red.startBeat, red.endBeat, written.startBeat, written.endBeat) &&
        matchesSpan(red.expectedStartBeat, red.expectedEndBeat, inv.startBeat, inv.endBeat);
    if (!spansMatch) {
        return false;
    }
    const startGuardMatches =
        forward.expectedStartBeat === undefined || Object.is(inv.startBeat, forward.expectedStartBeat);
    const endGuardMatches = forward.expectedEndBeat === undefined || Object.is(inv.endBeat, forward.expectedEndBeat);
    return startGuardMatches && endGuardMatches;
}

function isOrderedForDirection(
    direction: 'left' | 'right',
    current: GuardedSectionBeats,
    neighbor: GuardedSectionBeats
): boolean {
    const first = direction === 'right' ? current : neighbor;
    const second = direction === 'right' ? neighbor : current;
    return first.startBeat < second.startBeat || (first.startBeat === second.startBeat && first.index < second.index);
}

function matchesReorderIdsAndIndices(
    forward: ReorderPayload,
    pair: { inverse: [GuardedSectionBeats, GuardedSectionBeats]; redo: [GuardedSectionBeats, GuardedSectionBeats] }
): boolean {
    const [invCurrent, invNeighbor] = pair.inverse;
    const [redoCurrent, redoNeighbor] = pair.redo;
    const idsMatch =
        invCurrent.sectionId === forward.sectionId &&
        redoCurrent.sectionId === forward.sectionId &&
        invNeighbor.sectionId === redoNeighbor.sectionId &&
        (forward.expectedNeighborId === undefined || invNeighbor.sectionId === forward.expectedNeighborId);
    const indicesSwapped = invCurrent.index === redoNeighbor.index && invNeighbor.index === redoCurrent.index;
    return idsMatch && indicesSwapped && isOrderedForDirection(forward.direction, invCurrent, invNeighbor);
}

function matchesReorderPair(
    forward: ReorderPayload,
    pair: { inverse: [GuardedSectionBeats, GuardedSectionBeats]; redo: [GuardedSectionBeats, GuardedSectionBeats] }
): boolean {
    if (!matchesReorderIdsAndIndices(forward, pair)) {
        return false;
    }
    const [invCurrent, invNeighbor] = pair.inverse;
    const [redoCurrent, redoNeighbor] = pair.redo;
    const reordered = computeReorderedSectionPair(invCurrent, invNeighbor, forward.direction);
    return (
        matchesSpan(
            invCurrent.expectedStartBeat,
            invCurrent.expectedEndBeat,
            reordered.current.startBeat,
            reordered.current.endBeat
        ) &&
        matchesSpan(
            redoCurrent.startBeat,
            redoCurrent.endBeat,
            reordered.current.startBeat,
            reordered.current.endBeat
        ) &&
        matchesSpan(
            invNeighbor.expectedStartBeat,
            invNeighbor.expectedEndBeat,
            reordered.neighbor.startBeat,
            reordered.neighbor.endBeat
        ) &&
        matchesSpan(
            redoNeighbor.startBeat,
            redoNeighbor.endBeat,
            reordered.neighbor.startBeat,
            reordered.neighbor.endBeat
        ) &&
        matchesSpan(
            redoCurrent.expectedStartBeat,
            redoCurrent.expectedEndBeat,
            invCurrent.startBeat,
            invCurrent.endBeat
        ) &&
        matchesSpan(
            redoNeighbor.expectedStartBeat,
            redoNeighbor.expectedEndBeat,
            invNeighbor.startBeat,
            invNeighbor.endBeat
        )
    );
}

function matchesRestoreSectionItem(
    fwd: GuardedSectionBeats,
    inv: GuardedSectionBeats,
    red: GuardedSectionBeats
): boolean {
    return (
        inv.sectionId === fwd.sectionId &&
        red.sectionId === fwd.sectionId &&
        red.index === fwd.index &&
        matchesSpan(inv.startBeat, inv.endBeat, fwd.expectedStartBeat, fwd.expectedEndBeat) &&
        matchesSpan(inv.expectedStartBeat, inv.expectedEndBeat, fwd.startBeat, fwd.endBeat) &&
        matchesSpan(red.startBeat, red.endBeat, fwd.startBeat, fwd.endBeat) &&
        matchesSpan(red.expectedStartBeat, red.expectedEndBeat, inv.startBeat, inv.endBeat)
    );
}

export function isRestoreSectionBeatsSessionPayload(payload: unknown): boolean {
    return decodeRestoreSectionBeatsPayload(payload) !== null;
}

export function isMoveMarkerSessionEntry(entry: HandlerSessionActionEntry): boolean {
    return isMoveSessionEntry(entry, 'moveMarker', MOVE_MARKER_KEYS, clampMarkerBeat);
}

export function isMoveSectionSessionEntry(entry: HandlerSessionActionEntry): boolean {
    return isMoveSessionEntry(entry, 'moveSection', MOVE_SECTION_KEYS, clampSectionStartBeat);
}

export function isResizeSectionSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'resizeSection') {
        return false;
    }
    const forward = decodeResizePayload(entry.action.payload);
    if (!forward) {
        return false;
    }
    if (entry.inverseAction === null) {
        return entry.redoAction === undefined;
    }
    const pair = decodeRestoreSectionPair(entry, 1);
    const inv = pair?.inverse[0];
    const red = pair?.redo[0];
    return inv !== undefined && red !== undefined && matchesResizePair(forward, inv, red);
}

export function isReorderSectionSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'reorderSection') {
        return false;
    }
    const forward = decodeReorderPayload(entry.action.payload);
    if (!forward) {
        return false;
    }
    if (entry.inverseAction === null) {
        return entry.redoAction === undefined;
    }
    const pair = decodeRestoreSectionPair(entry, 2);
    const [invCurrent, invNeighbor] = pair?.inverse ?? [];
    const [redoCurrent, redoNeighbor] = pair?.redo ?? [];
    if (!invCurrent || !invNeighbor || !redoCurrent || !redoNeighbor) {
        return false;
    }
    return matchesReorderPair(forward, { inverse: [invCurrent, invNeighbor], redo: [redoCurrent, redoNeighbor] });
}

export function isRestoreSectionBeatsSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'restoreSectionBeats') {
        return false;
    }
    const forward = decodeRestoreSectionBeatsPayload(entry.action.payload);
    if (!forward) {
        return false;
    }
    if (entry.inverseAction === null) {
        return entry.redoAction === undefined;
    }
    const pair = decodeRestoreSectionPair(entry, forward.length);
    if (!pair) {
        return false;
    }
    return forward.every((fwd, i) => {
        const inv = pair.inverse[i];
        const red = pair.redo[i];
        return inv !== undefined && red !== undefined && matchesRestoreSectionItem(fwd, inv, red);
    });
}
