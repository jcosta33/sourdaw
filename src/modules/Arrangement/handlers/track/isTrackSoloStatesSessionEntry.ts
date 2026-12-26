import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

const RESTORE_KEYS = ['expected', 'replacement'] as const;
const SOLO_STATE_KEYS = ['trackId', 'soloed'] as const;

type TrackSoloStateSnapshot = {
    readonly trackId: string;
    readonly soloed: boolean;
};

type RestoreTrackSoloStatesPayload = {
    readonly expected: readonly TrackSoloStateSnapshot[];
    readonly replacement: readonly TrackSoloStateSnapshot[];
};

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    const ownKeys = Object.keys(value);
    return ownKeys.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isNonEmptyDenseArray(value: unknown): value is unknown[] {
    return Array.isArray(value) && Object.keys(value).length === value.length && value.length > 0;
}

function parseTrackSoloStateList(value: unknown): Map<string, boolean> | null {
    if (!isNonEmptyDenseArray(value)) {
        return null;
    }
    const statesByTrackId = new Map<string, boolean>();
    for (const item of value) {
        if (!isRecord(item) || !hasExactKeys(item, SOLO_STATE_KEYS)) {
            return null;
        }
        if (!isNonEmptyString(item.trackId) || typeof item.soloed !== 'boolean') {
            return null;
        }
        if (statesByTrackId.has(item.trackId)) {
            return null;
        }
        statesByTrackId.set(item.trackId, item.soloed);
    }
    return statesByTrackId;
}

export function isRestoreTrackSoloStatesPayload(payload: unknown): payload is RestoreTrackSoloStatesPayload {
    if (!isRecord(payload) || !hasExactKeys(payload, RESTORE_KEYS)) {
        return false;
    }
    const expectedById = parseTrackSoloStateList(payload.expected);
    const replacementById = parseTrackSoloStateList(payload.replacement);
    if (!expectedById || !replacementById || expectedById.size !== replacementById.size) {
        return false;
    }
    for (const [trackId, expectedSoloed] of expectedById) {
        if (!replacementById.has(trackId) || replacementById.get(trackId) === expectedSoloed) {
            return false;
        }
    }
    return true;
}

function matchesClearSolosTransition(
    inverse: RestoreTrackSoloStatesPayload,
    redo: RestoreTrackSoloStatesPayload
): boolean {
    if (!valuesEqual(inverse.expected, redo.replacement) || !valuesEqual(inverse.replacement, redo.expected)) {
        return false;
    }
    if (inverse.expected.length !== inverse.replacement.length) {
        return false;
    }
    return inverse.expected.every((expectedItem, index) => {
        const replacementItem = inverse.replacement[index];
        return (
            replacementItem !== undefined &&
            expectedItem.soloed === false &&
            replacementItem.soloed === true &&
            expectedItem.trackId === replacementItem.trackId
        );
    });
}

export function isClearSolosSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.action.type !== 'clearSolos' ||
        (entry.action as { payload?: unknown }).payload !== undefined ||
        entry.inverseAction?.type !== 'restoreTrackSoloStates' ||
        entry.redoAction?.type !== 'restoreTrackSoloStates'
    ) {
        return false;
    }
    const inverse = entry.inverseAction.payload;
    const redo = entry.redoAction.payload;
    if (!isRestoreTrackSoloStatesPayload(inverse) || !isRestoreTrackSoloStatesPayload(redo)) {
        return false;
    }
    return matchesClearSolosTransition(inverse, redo);
}
