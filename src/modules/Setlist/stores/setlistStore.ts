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

function isValidSetlistItem(value: unknown): value is SetlistItem {
    if (!isRecord(value)) {
        return false;
    }
    if (typeof value.id !== 'string' || typeof value.name !== 'string') {
        return false;
    }
    if (value.projectPath !== null && typeof value.projectPath !== 'string') {
        return false;
    }
    if (value.bpm !== null && (typeof value.bpm !== 'number' || !Number.isFinite(value.bpm) || value.bpm <= 0)) {
        return false;
    }
    if (
        value.timeSignature !== null &&
        (!isRecord(value.timeSignature) ||
            !isPositiveInteger(value.timeSignature.numerator) ||
            !isPositiveInteger(value.timeSignature.denominator))
    ) {
        return false;
    }
    if (!isFiniteNonNegativeNumber(value.estimatedDuration) || typeof value.notes !== 'string') {
        return false;
    }
    if (
        value.programChange !== null &&
        (!isRecord(value.programChange) ||
            !isNonNegativeInteger(value.programChange.channel) ||
            !isNonNegativeInteger(value.programChange.program))
    ) {
        return false;
    }
    if (typeof value.color !== 'string' || typeof value.autoStop !== 'boolean') {
        return false;
    }
    if (!isFiniteNonNegativeNumber(value.gapSeconds)) {
        return false;
    }
    return isUnknownArray(value.markers) && value.markers.every(isValidMarker);
}

function cloneSetlistItem(item: SetlistItem): SetlistItem {
    return {
        id: item.id,
        name: item.name,
        projectPath: item.projectPath,
        bpm: item.bpm,
        timeSignature: item.timeSignature
            ? { numerator: item.timeSignature.numerator, denominator: item.timeSignature.denominator }
            : null,
        estimatedDuration: item.estimatedDuration,
        notes: item.notes,
        programChange: item.programChange
            ? { channel: item.programChange.channel, program: item.programChange.program }
            : null,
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

    const rawItems = isUnknownArray(value.items) ? value.items : [];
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
        logger.warn(`Discarding ${String(rejected.length)} invalid setlist item(s): ${rejected.map(describeItemForLog).join('; ')}`);
    }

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
            currentValue.currentIndex !== nextValue.currentIndex &&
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
