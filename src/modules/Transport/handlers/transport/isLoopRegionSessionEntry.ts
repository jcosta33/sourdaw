import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

export type LoopRegion = {
    readonly loopStart: number;
    readonly loopEnd: number;
    readonly isLooping: boolean;
};

const LOOP_REGION_KEYS = ['loopStart', 'loopEnd', 'isLooping'] as const;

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

export function isRestoreLoopRegionPayload(
    payload: unknown
): payload is { expected: LoopRegion; replacement: LoopRegion } {
    return (
        isRecord(payload) &&
        Object.keys(payload).length === 2 &&
        isValidLoopRegion(payload.expected) &&
        isValidLoopRegion(payload.replacement)
    );
}

function loopRegionsEqual(a: LoopRegion, b: LoopRegion): boolean {
    return a.loopStart === b.loopStart && a.loopEnd === b.loopEnd && a.isLooping === b.isLooping;
}

export function isSetLoopRegionSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'setLoopRegion' || !isRecord(action.payload)) {
        return false;
    }
    const { startBeat, endBeat } = action.payload;
    if (
        typeof startBeat !== 'number' ||
        !Number.isFinite(startBeat) ||
        typeof endBeat !== 'number' ||
        !Number.isFinite(endBeat)
    ) {
        return false;
    }
    const normalizedStart = Math.max(0, Math.min(startBeat, endBeat));
    const normalizedEnd = Math.max(startBeat, endBeat);

    if (
        !inverseAction ||
        inverseAction.type !== 'restoreLoopRegion' ||
        !isRestoreLoopRegionPayload(inverseAction.payload)
    ) {
        return false;
    }
    if (!redoAction || redoAction.type !== 'restoreLoopRegion' || !isRestoreLoopRegionPayload(redoAction.payload)) {
        return false;
    }

    const before = inverseAction.payload.replacement;
    const after = inverseAction.payload.expected;

    if (
        after.loopStart !== normalizedStart ||
        after.loopEnd !== normalizedEnd ||
        after.isLooping !== before.isLooping
    ) {
        return false;
    }
    if (before.loopStart === after.loopStart && before.loopEnd === after.loopEnd) {
        return false; // no-op
    }

    return (
        loopRegionsEqual(redoAction.payload.expected, before) && loopRegionsEqual(redoAction.payload.replacement, after)
    );
}

export function isSetLoopEnabledSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'setLoopEnabled' || !isRecord(action.payload) || typeof action.payload.enabled !== 'boolean') {
        return false;
    }
    const enabled = action.payload.enabled;

    if (!inverseAction) {
        return false;
    }

    if (inverseAction.type === 'setLoopEnabled') {
        return (
            redoAction === undefined &&
            isRecord(inverseAction.payload) &&
            typeof inverseAction.payload.enabled === 'boolean' &&
            inverseAction.payload.enabled !== enabled
        );
    }

    if (inverseAction.type === 'restoreLoopRegion') {
        if (enabled !== true || !redoAction || redoAction.type !== 'restoreLoopRegion') {
            return false;
        }
        if (!isRestoreLoopRegionPayload(inverseAction.payload) || !isRestoreLoopRegionPayload(redoAction.payload)) {
            return false;
        }
        const before = inverseAction.payload.replacement;
        const after = inverseAction.payload.expected;
        if (before.isLooping !== false || before.loopEnd > before.loopStart) {
            return false;
        }
        if (after.isLooping !== true || after.loopStart !== 0 || after.loopEnd <= after.loopStart) {
            return false;
        }
        return (
            loopRegionsEqual(redoAction.payload.expected, before) &&
            loopRegionsEqual(redoAction.payload.replacement, after)
        );
    }

    return false;
}

export function isToggleLoopSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'toggleLoop' || action.payload !== undefined) {
        return false;
    }

    if (
        !inverseAction ||
        inverseAction.type !== 'restoreLoopRegion' ||
        !isRestoreLoopRegionPayload(inverseAction.payload)
    ) {
        return false;
    }
    if (!redoAction || redoAction.type !== 'restoreLoopRegion' || !isRestoreLoopRegionPayload(redoAction.payload)) {
        return false;
    }

    const before = inverseAction.payload.replacement;
    const after = inverseAction.payload.expected;

    const beforeLooping = before.isLooping;
    const afterLooping = after.isLooping;

    if (afterLooping !== !beforeLooping) {
        return false;
    }

    if (!afterLooping) {
        if (after.loopStart !== before.loopStart || after.loopEnd !== before.loopEnd) {
            return false;
        }
    } else {
        const sameRegion = after.loopStart === before.loopStart && after.loopEnd === before.loopEnd;
        const defaultRegion = before.loopEnd <= before.loopStart && after.loopStart === 0 && after.loopEnd > 0;
        if (!sameRegion && !defaultRegion) {
            return false;
        }
    }

    return (
        loopRegionsEqual(redoAction.payload.expected, before) && loopRegionsEqual(redoAction.payload.replacement, after)
    );
}
