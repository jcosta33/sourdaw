import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

export type LoopRegion = {
    readonly loopStart: number;
    readonly loopEnd: number;
    readonly isLooping: boolean;
};

const LOOP_REGION_KEYS = ['loopStart', 'loopEnd', 'isLooping'] as const;

export function normalizeLoopRegionBounds(startBeat: number, endBeat: number): { loopStart: number; loopEnd: number } {
    const loopStart = Math.max(0, Math.min(startBeat, endBeat));
    const loopEnd = Math.max(loopStart, startBeat, endBeat);
    return { loopStart, loopEnd };
}

export function isValidLoopRegion(value: unknown): value is LoopRegion {
    if (!isRecord(value) || Object.keys(value).length !== LOOP_REGION_KEYS.length) {
        return false;
    }
    const { loopStart, loopEnd, isLooping } = value;
    return (
        typeof loopStart === 'number' &&
        Number.isFinite(loopStart) &&
        loopStart >= 0 &&
        typeof loopEnd === 'number' &&
        Number.isFinite(loopEnd) &&
        loopEnd >= loopStart &&
        typeof isLooping === 'boolean' &&
        (!isLooping || loopEnd > loopStart)
    );
}

function loopRegionsEqual(a: LoopRegion, b: LoopRegion): boolean {
    return a.loopStart === b.loopStart && a.loopEnd === b.loopEnd && a.isLooping === b.isLooping;
}

export function isRestoreLoopRegionPayload(
    payload: unknown
): payload is { expected: LoopRegion; replacement: LoopRegion } {
    return (
        isRecord(payload) &&
        Object.keys(payload).length === 2 &&
        isValidLoopRegion(payload.expected) &&
        isValidLoopRegion(payload.replacement) &&
        !loopRegionsEqual(payload.expected, payload.replacement)
    );
}

function extractRestoreLoopPair(entry: HandlerSessionActionEntry): { before: LoopRegion; after: LoopRegion } | null {
    const { inverseAction, redoAction } = entry;
    if (
        inverseAction?.type !== 'restoreLoopRegion' ||
        redoAction?.type !== 'restoreLoopRegion' ||
        !isRestoreLoopRegionPayload(inverseAction.payload) ||
        !isRestoreLoopRegionPayload(redoAction.payload)
    ) {
        return null;
    }
    const before = inverseAction.payload.replacement;
    const after = inverseAction.payload.expected;
    if (
        !loopRegionsEqual(redoAction.payload.expected, before) ||
        !loopRegionsEqual(redoAction.payload.replacement, after)
    ) {
        return null;
    }
    return { before, after };
}

function readSetLoopRegionBeats(
    action: HandlerSessionActionEntry['action']
): { loopStart: number; loopEnd: number } | null {
    if (action.type !== 'setLoopRegion' || !isRecord(action.payload)) {
        return null;
    }
    const { startBeat, endBeat } = action.payload;
    if (
        typeof startBeat !== 'number' ||
        !Number.isFinite(startBeat) ||
        typeof endBeat !== 'number' ||
        !Number.isFinite(endBeat)
    ) {
        return null;
    }
    return normalizeLoopRegionBounds(startBeat, endBeat);
}

export function isSetLoopRegionSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const normalized = readSetLoopRegionBeats(entry.action);
    const pair = extractRestoreLoopPair(entry);
    if (!normalized || !pair) {
        return false;
    }
    const { before, after } = pair;
    const expectedIsLooping = before.isLooping && normalized.loopEnd > normalized.loopStart;
    return (
        after.loopStart === normalized.loopStart &&
        after.loopEnd === normalized.loopEnd &&
        after.isLooping === expectedIsLooping &&
        !loopRegionsEqual(before, after)
    );
}

function isPlainToggleLoopEnabledEntry(entry: HandlerSessionActionEntry, enabled: boolean): boolean {
    const { inverseAction, redoAction } = entry;
    return (
        inverseAction?.type === 'setLoopEnabled' &&
        redoAction === undefined &&
        isRecord(inverseAction.payload) &&
        typeof inverseAction.payload.enabled === 'boolean' &&
        inverseAction.payload.enabled !== enabled
    );
}

function isEmptyRegionEnableLoopEntry(entry: HandlerSessionActionEntry, enabled: boolean): boolean {
    if (!enabled) {
        return false;
    }
    const pair = extractRestoreLoopPair(entry);
    if (!pair) {
        return false;
    }
    const { before, after } = pair;
    return (
        before.isLooping === false &&
        before.loopEnd <= before.loopStart &&
        after.isLooping === true &&
        after.loopStart === 0 &&
        after.loopEnd > after.loopStart
    );
}

export function isSetLoopEnabledSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action } = entry;
    if (action.type !== 'setLoopEnabled' || !isRecord(action.payload) || typeof action.payload.enabled !== 'boolean') {
        return false;
    }
    const enabled = action.payload.enabled;
    return isPlainToggleLoopEnabledEntry(entry, enabled) || isEmptyRegionEnableLoopEntry(entry, enabled);
}

function hasValidToggleLoopTransition(before: LoopRegion, after: LoopRegion): boolean {
    if (after.isLooping !== !before.isLooping) {
        return false;
    }
    if (!after.isLooping) {
        return after.loopStart === before.loopStart && after.loopEnd === before.loopEnd;
    }
    const sameRegion = after.loopStart === before.loopStart && after.loopEnd === before.loopEnd;
    const defaultRegion = before.loopEnd <= before.loopStart && after.loopStart === 0 && after.loopEnd > 0;
    return sameRegion || defaultRegion;
}

export function isToggleLoopSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const rawAction: { payload?: unknown } = entry.action;
    if (entry.action.type !== 'toggleLoop' || rawAction.payload !== undefined) {
        return false;
    }
    const pair = extractRestoreLoopPair(entry);
    return pair !== null && hasValidToggleLoopTransition(pair.before, pair.after);
}
