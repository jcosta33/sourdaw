import { logger } from '#/infra/logger/appLogger';
import { createStore } from '#/infra/store/createStore';
import { createAutomergeStorage } from '#/infra/store/storage/createAutomergeStorage';
import { jsonValuesEqual } from '#/utils/jsonSemanticEquality';

const DOC_PREFIX_ROOT = 'root';

export type SetlistItem = {
    id: string;
    name: string;
    /** Project file path to load (null = stays in current project) */
    projectPath: string | null;
    /** BPM for this item (null = use project tempo) */
    bpm: number | null;
    timeSignature: { numerator: number; denominator: number } | null;
    /** Duration in seconds (estimated, for display) */
    estimatedDuration: number;
    notes: string;
    /** MIDI program change to send on item start */
    programChange: { channel: number; program: number } | null;
    color: string;
    autoStop: boolean;
    gapSeconds: number;
    markers: Array<{ beatOffset: number; name: string }>;
};

export type SetlistState = {
    name: string;
    items: SetlistItem[];
    currentIndex: number;
    autoAdvance: boolean;
    countInBars: number;
};

export const defaultSetlistState: SetlistState = {
    name: 'Untitled Setlist',
    items: [],
    currentIndex: 0,
    autoAdvance: false,
    countInBars: 1,
};

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is unknown[] {
    return Array.isArray(value);
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNonNegativeInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value > 0;
}

function isValidMarker(value: unknown): value is { beatOffset: number; name: string } {
    return (
        isRecord(value) &&
        typeof value.beatOffset === 'number' &&
        Number.isFinite(value.beatOffset) &&
        typeof value.name === 'string'
    );
}

function isValidNullableString(value: unknown): value is string | null {
    return value === null || typeof value === 'string';
}

function isValidNullableBpm(value: unknown): value is number | null {
    return value === null || (typeof value === 'number' && Number.isFinite(value) && value > 0);
}

function isValidNullableTimeSignature(value: unknown): value is SetlistItem['timeSignature'] {
    return (
        value === null ||
        (isRecord(value) && isPositiveInteger(value.numerator) && isPositiveInteger(value.denominator))
    );
}

function isValidNullableProgramChange(value: unknown): value is SetlistItem['programChange'] {
    return (
        value === null ||
        (isRecord(value) && isNonNegativeInteger(value.channel) && isNonNegativeInteger(value.program))
    );
}

function isValidSetlistItemMeta(value: UnknownRecord): boolean {
    return (
        typeof value.id === 'string' &&
        typeof value.name === 'string' &&
        isValidNullableString(value.projectPath) &&
        typeof value.notes === 'string' &&
        typeof value.color === 'string'
    );
}

function isValidSetlistItemTiming(value: UnknownRecord): boolean {
    return (
        typeof value.autoStop === 'boolean' &&
        isFiniteNonNegativeNumber(value.estimatedDuration) &&
        isFiniteNonNegativeNumber(value.gapSeconds) &&
        isValidNullableBpm(value.bpm) &&
        isValidNullableTimeSignature(value.timeSignature)
    );
}

function isValidSetlistItem(value: unknown): value is SetlistItem {
    if (!isRecord(value)) {
        return false;
    }
    return (
        isValidSetlistItemMeta(value) &&
        isValidSetlistItemTiming(value) &&
        isValidNullableProgramChange(value.programChange) &&
        isUnknownArray(value.markers) &&
        value.markers.every(isValidMarker)
    );
}

function cloneTimeSignature(timeSignature: SetlistItem['timeSignature']): SetlistItem['timeSignature'] {
    if (!timeSignature) {
        return null;
    }
    return { numerator: timeSignature.numerator, denominator: timeSignature.denominator };
}

function cloneProgramChange(programChange: SetlistItem['programChange']): SetlistItem['programChange'] {
    if (!programChange) {
        return null;
    }
    return { channel: programChange.channel, program: programChange.program };
}

function cloneSetlistItem(item: SetlistItem): SetlistItem {
    return {
        id: item.id,
        name: item.name,
        projectPath: item.projectPath,
        bpm: item.bpm,
        timeSignature: cloneTimeSignature(item.timeSignature),
        estimatedDuration: item.estimatedDuration,
        notes: item.notes,
        programChange: cloneProgramChange(item.programChange),
        color: item.color,
        autoStop: item.autoStop,
        gapSeconds: item.gapSeconds,
        markers: item.markers.map((marker) => ({ beatOffset: marker.beatOffset, name: marker.name })),
    };
}

function describeItemForLog(value: unknown): string {
    if (!isRecord(value)) {
        return String(value);
    }
    const id = typeof value.id === 'string' ? value.id : '<no id>';
    const name = typeof value.name === 'string' ? value.name : '<no name>';
    return `id=${id} name=${name}`;
}

function filterValidSetlistItems(rawItems: unknown): SetlistItem[] {
    if (!isUnknownArray(rawItems)) {
        return [];
    }

    const items: SetlistItem[] = [];
    const rejected: unknown[] = [];

    for (const candidate of rawItems) {
        if (isValidSetlistItem(candidate)) {
            items.push(cloneSetlistItem(candidate));
        } else {
            rejected.push(candidate);
        }
    }

    if (rejected.length > 0) {
        logger.warn(
            `Discarding ${String(rejected.length)} invalid setlist item(s): ${rejected.map(describeItemForLog).join('; ')}`
        );
    }

    return items;
}

/**
 * Validate and normalize setlist data arriving from the project document or a
 * snapshot file. `currentIndex` is runtime playback cursor state and is always
 * reset to `0` here so a load or missing slot never inherits an outgoing
 * project's cursor.
 */
export function sanitizeSetlistState(value: unknown): SetlistState {
    if (!isRecord(value)) {
        if (value !== undefined) {
            logger.warn('Discarding corrupt stored setlist state (not an object); using defaults.', value);
        }
        return { ...defaultSetlistState, items: [] };
    }

    const name = typeof value.name === 'string' ? value.name : defaultSetlistState.name;
    const autoAdvance = typeof value.autoAdvance === 'boolean' ? value.autoAdvance : defaultSetlistState.autoAdvance;
    const countInBars = isNonNegativeInteger(value.countInBars) ? value.countInBars : defaultSetlistState.countInBars;
    const items = filterValidSetlistItems(value.items);

    return {
        name,
        items,
        currentIndex: 0,
        autoAdvance,
        countInBars,
    };
}

/**
 * Keep the local playback cursor on the same song when a CRDT projection
 * refreshes `items` during an active session, clamping to bounds if removed.
 */
export function projectSetlistCursor(
    nextItems: readonly SetlistItem[],
    prevItems: readonly SetlistItem[],
    prevIndex: number
): number {
    if (nextItems.length === 0) {
        return 0;
    }

    const prevItem = prevItems[prevIndex];
    if (prevItem) {
        const nextIndex = nextItems.findIndex((item) => item.id === prevItem.id);
        if (nextIndex !== -1) {
            return nextIndex;
        }
    }

    return Math.max(0, Math.min(prevIndex, nextItems.length - 1));
}

export const setlistStore = createStore<SetlistState>({
    storage: createAutomergeStorage(DOC_PREFIX_ROOT, 'setlist', {
        isLocalRuntimeStateUpdate: ({ currentValue, nextValue }) =>
            currentValue.name === nextValue.name &&
            currentValue.autoAdvance === nextValue.autoAdvance &&
            currentValue.countInBars === nextValue.countInBars &&
            jsonValuesEqual(currentValue.items, nextValue.items),
        preserveLocalRuntimeStateOnRecompute: true,
        projectLocalRuntimeUpdatesAcrossOwners: true,
        fromCrdt: sanitizeSetlistState,
        hydrateMissing: () => ({ ...defaultSetlistState, items: [] }),
        projectCommittedLocalState: ({ authorityValue, localValue }) => ({
            ...authorityValue,
            currentIndex: projectSetlistCursor(authorityValue.items, localValue.items, localValue.currentIndex),
        }),
        toCrdt: ({ name, items, autoAdvance, countInBars }) => ({
            name,
            items: items.map(cloneSetlistItem),
            autoAdvance,
            countInBars,
        }),
    }),
    initialData: defaultSetlistState,
    sanitize: sanitizeSetlistState,
});
