import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { createPunchRegionPatch } from '../../useCases/transportControls/punchRegion';

export type PunchRegion = {
    readonly punchInBeat: number;
    readonly punchOutBeat: number;
};

const PUNCH_REGION_KEYS = ['punchInBeat', 'punchOutBeat'] as const;

export function isValidPunchRegion(value: unknown): value is PunchRegion {
    if (!isRecord(value) || Object.keys(value).length !== PUNCH_REGION_KEYS.length) {
        return false;
    }
    const { punchInBeat, punchOutBeat } = value;
    return (
        Object.hasOwn(value, 'punchInBeat') &&
        Object.hasOwn(value, 'punchOutBeat') &&
        typeof punchInBeat === 'number' &&
        Number.isFinite(punchInBeat) &&
        punchInBeat >= 0 &&
        typeof punchOutBeat === 'number' &&
        Number.isFinite(punchOutBeat) &&
        punchOutBeat > punchInBeat
    );
}

function punchRegionsEqual(a: PunchRegion, b: PunchRegion): boolean {
    return a.punchInBeat === b.punchInBeat && a.punchOutBeat === b.punchOutBeat;
}

export function isRestorePunchRegionPayload(
    payload: unknown
): payload is { expected: PunchRegion; replacement: PunchRegion } {
    return (
        isRecord(payload) &&
        Object.keys(payload).length === 2 &&
        Object.hasOwn(payload, 'expected') &&
        Object.hasOwn(payload, 'replacement') &&
        isValidPunchRegion(payload.expected) &&
        isValidPunchRegion(payload.replacement) &&
        !punchRegionsEqual(payload.expected, payload.replacement)
    );
}

function extractRestorePunchPair(entry: HandlerSessionActionEntry): { before: PunchRegion; after: PunchRegion } | null {
    const { inverseAction, redoAction } = entry;
    if (
        inverseAction?.type !== 'restorePunchRegion' ||
        redoAction?.type !== 'restorePunchRegion' ||
        !isRestorePunchRegionPayload(inverseAction.payload) ||
        !isRestorePunchRegionPayload(redoAction.payload)
    ) {
        return null;
    }
    const before = inverseAction.payload.replacement;
    const after = inverseAction.payload.expected;
    if (
        !punchRegionsEqual(redoAction.payload.expected, before) ||
        !punchRegionsEqual(redoAction.payload.replacement, after)
    ) {
        return null;
    }
    return { before, after };
}

function isSetPunchEdgeSessionEntry(
    entry: HandlerSessionActionEntry,
    actionType: 'setPunchIn' | 'setPunchOut',
    edge: 'in' | 'out'
): boolean {
    const { action } = entry;
    if (
        action.type !== actionType ||
        !isRecord(action.payload) ||
        Object.keys(action.payload).length !== 1 ||
        !Object.hasOwn(action.payload, 'beat') ||
        typeof action.payload.beat !== 'number' ||
        !Number.isFinite(action.payload.beat)
    ) {
        return false;
    }
    const pair = extractRestorePunchPair(entry);
    if (!pair) {
        return false;
    }
    const expectedPatch = createPunchRegionPatch({ current: pair.before, beat: action.payload.beat, edge });
    if (expectedPatch === null) {
        return false;
    }
    const expectedAfter: PunchRegion = {
        punchInBeat: expectedPatch.punchInBeat ?? pair.before.punchInBeat,
        punchOutBeat: expectedPatch.punchOutBeat ?? pair.before.punchOutBeat,
    };
    return punchRegionsEqual(pair.after, expectedAfter);
}

export function isSetPunchInSessionEntry(entry: HandlerSessionActionEntry): boolean {
    return isSetPunchEdgeSessionEntry(entry, 'setPunchIn', 'in');
}

export function isSetPunchOutSessionEntry(entry: HandlerSessionActionEntry): boolean {
    return isSetPunchEdgeSessionEntry(entry, 'setPunchOut', 'out');
}
